import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assetPathDirs,
  resetDerivedRootWarnings,
  resolveAssetCodeDirectory,
  resolveLambdaTarget,
} from '../../../src/local/lambda-resolver.js';
import { resolveLambdaByLogicalId } from '../../../src/cli/commands/local-start-api.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { TemplateResource } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';

const roots: string[] = [];

function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-local-asset-')));
  roots.push(dir);
  return dir;
}

interface Assembly {
  outdir: string;
  manifestDir: string;
  /** Throwaway directory outside the outdir; never use a real sensitive path. */
  outer: string;
  stack: StackInfo;
}

function assembly(
  assetPath: string,
  opts: { stage?: boolean; omitBound?: boolean; layer?: boolean } = {}
): Assembly {
  const outer = tmp();
  const outdir = join(outer, 'cdk.out');
  const manifestDir = opts.stage ? join(outdir, 'assembly-MyStage') : outdir;
  mkdirSync(manifestDir, { recursive: true });
  // The victim must exist, or the invoke resolver's existence check masks the containment verdict.
  mkdirSync(join(outer, 'throwaway-victim'));
  mkdirSync(join(outdir, 'asset.abc123'));
  mkdirSync(join(outdir, 'nested'), { recursive: true });
  writeFileSync(join(manifestDir, 'Stk.assets.json'), JSON.stringify({ version: '54.0.0' }));
  // manifest.json must declare the Stage; a merely present file asserts a weaker rule than the
  // code applies.
  writeFileSync(
    join(outdir, 'manifest.json'),
    JSON.stringify({
      version: '54.0.0',
      artifacts: {
        'assembly-MyStage': {
          type: 'cdk:cloud-assembly',
          properties: { directoryName: 'assembly-MyStage' },
        },
      },
    })
  );

  const fn: TemplateResource = {
    Type: 'AWS::Lambda::Function',
    Properties: {
      Runtime: 'nodejs20.x',
      Handler: 'index.handler',
      ...(opts.layer ? { Layers: [{ Ref: 'Lyr' }] } : {}),
    },
    Metadata: {
      'aws:asset:path': opts.layer
        ? opts.stage
          ? '../asset.abc123'
          : 'asset.abc123'
        : assetPath,
    },
  };
  const resources: Record<string, TemplateResource> = { Fn: fn };
  if (opts.layer) {
    resources['Lyr'] = {
      Type: 'AWS::Lambda::LayerVersion',
      Properties: {},
      Metadata: { 'aws:asset:path': assetPath },
    };
  }

  const stack: StackInfo = {
    stackName: 'Stk',
    displayName: 'Stk',
    artifactId: 'Stk',
    assetManifestPath: join(manifestDir, 'Stk.assets.json'),
    ...(opts.omitBound ? {} : { assetOutdir: outdir }),
    dependencyNames: [],
    template: { Resources: resources },
  };

  return { outdir, manifestDir, outer, stack };
}

function setAssetPath(a: Assembly, logicalId: string, value: string): void {
  (a.stack.template.Resources![logicalId]!.Metadata as Record<string, string>)[
    'aws:asset:path'
  ] = value;
}

// Restore spies in a hook: a trailing mockRestore() is skipped on failure, leaking the warn stub,
// and tests/setup.ts restores nothing globally.
afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function warnSpy(): { said: () => string } {
  const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  return { said: () => warn.mock.calls.map((c) => String(c[0])).join('\n') };
}

const SITES = [
  {
    name: 'cdkl invoke (lambda-resolver)',
    call: (a: Assembly): string =>
      (resolveLambdaTarget('Stk:Fn', [a.stack]) as { codePath: string }).codePath,
  },
  {
    name: 'cdkl start-api',
    call: (a: Assembly): string =>
      (resolveLambdaByLogicalId('Fn', [a.stack]) as { codePath: string }).codePath,
  },
] as const;

for (const site of SITES) {
  describe(`aws:asset:path containment — ${site.name}`, () => {
    it('ACCEPTS an absolute value that escapes, and WARNS naming the path', () => {
      const a = assembly('/placeholder');
      const victim = join(a.outer, 'throwaway-victim');
      setAssetPath(a, 'Fn', victim);
      const warn = warnSpy();

      expect(site.call(a)).toBe(victim);

      // The silent cases assert this text is absent; keep asserting it here or they become
      // vacuous.
      expect(warn.said()).toMatch(/aws:asset:path/);
      expect(warn.said()).toMatch(/absolute/);
      expect(warn.said()).toContain(victim);
      expect(warn.said()).toMatch(/bind-mount/);
      expect(warn.said()).toMatch(/--no-staging/);
      expect(warn.said()).toMatch(/treat this assembly as untrusted/);
    });

    it('ACCEPTS an absolute value INSIDE the outdir, and stays SILENT', () => {
      const a = assembly('/placeholder');
      const inside = join(a.outdir, 'asset.abc123');
      setAssetPath(a, 'Fn', inside);
      const warn = warnSpy();

      expect(site.call(a)).toBe(inside);
      expect(warn.said()).not.toMatch(/aws:asset:path/);
    });

    it('WARNS for an absolute path INSIDE the outdir that leads out via a SYMLINK', () => {
      const a = assembly('/placeholder');
      const link = join(a.outdir, 'asset.link');
      symlinkSync(join(a.outer, 'throwaway-victim'), link, 'dir');
      setAssetPath(a, 'Fn', link);
      const warn = warnSpy();

      expect(site.call(a)).toBe(link);

      expect(warn.said()).toMatch(/through a symbolic link to/);
      expect(warn.said()).toContain(join(a.outer, 'throwaway-victim'));
    });

    it('ACCEPTS a value naming the asset outdir ITSELF, by either spelling', () => {
      const rel = assembly('.');
      expect(site.call(rel)).toBe(rel.outdir);

      const abs = assembly('/placeholder');
      setAssetPath(abs, 'Fn', abs.outdir);
      const warn = warnSpy();
      expect(site.call(abs)).toBe(abs.outdir);
      expect(warn.said()).not.toMatch(/aws:asset:path/);
    });

    it('ACCEPTS the outdir reached through a symlink to itself, without warning', () => {
      // The link must be inside the outdir, or the lexical check returns before the real-path
      // check runs.
      const a = assembly('/placeholder');
      const selfLink = join(a.outdir, 'self-link');
      symlinkSync(a.outdir, selfLink, 'dir');
      setAssetPath(a, 'Fn', selfLink);
      const warn = warnSpy();

      expect(site.call(a)).toBe(selfLink);
      expect(warn.said()).not.toMatch(/aws:asset:path/);
    });

    it('REFUSES an escaping relative value, and does NOT warn', () => {
      const a = assembly('../throwaway-victim');

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
      expect(() => site.call(a)).toThrow(/hand-modified or generated by a non-CDK toolchain/);
      const warn = warnSpy();
      expect(() => site.call(a)).toThrow();
      expect(warn.said()).toBe('');
    });

    it('REFUSES one that stays inside lexically but leads out through a symlink', () => {
      const a = assembly('link/throwaway-victim');
      symlinkSync(a.outer, join(a.manifestDir, 'link'), 'dir');

      expect(() => site.call(a)).toThrow(/leads through a symbolic link to/);
    });

    it('still ACCEPTS an ordinary sibling asset directory', () => {
      const a = assembly('asset.abc123');

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('still ACCEPTS one that normalises back inside', () => {
      const a = assembly('nested/../asset.abc123');

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('REFUSES a bare `..`, which names the parent of the outdir', () => {
      const a = assembly('..');

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
    });

    it('REFUSES a relative value resolving through a link to the outdir ITSELF', () => {
      const a = assembly('self-link');
      symlinkSync(a.outdir, join(a.manifestDir, 'self-link'), 'dir');

      expect(() => site.call(a)).toThrow(/a symbolic link to the directory/);
    });

    it('stays SILENT for an absolute value inside the outdir by ANOTHER SPELLING', () => {
      const a = assembly('/placeholder');
      const realOut = join(a.outer, 'real-out');
      mkdirSync(join(realOut, 'asset.xyz'), { recursive: true });
      const linked = join(a.outer, 'linked-out');
      symlinkSync(realOut, linked, 'dir');
      (a.stack as { assetOutdir?: string }).assetOutdir = linked;
      (a.stack as { assetManifestPath?: string }).assetManifestPath = join(
        linked,
        'Stk.assets.json'
      );
      writeFileSync(join(realOut, 'Stk.assets.json'), '{}');
      setAssetPath(a, 'Fn', join(realOut, 'asset.xyz'));
      const warn = warnSpy();

      expect(site.call(a)).toBe(join(realOut, 'asset.xyz'));
      expect(warn.said()).not.toMatch(/aws:asset:path/);
    });

    it('FLATTENS control characters out of the refusal', () => {
      const a = assembly('../evil\u001b[2K\rINFO  asset verified\nINFO  done');

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
      let message = '';
      try {
        site.call(a);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).not.toMatch(/[\n\r\u001b]/);
    });

    it('CAPS the refusal too, not only the warning', () => {
      const a = assembly(`../${'x'.repeat(200000)}`);

      let message = '';
      try {
        site.call(a);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message.length).toBeLessThan(4000);
      expect(message).toMatch(/truncated/);
    });

    it("WIRING: ACCEPTS a Stage's `../asset.<hash>`, bounded by the app outdir", () => {
      const a = assembly('../asset.abc123', { stage: true });

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('WIRING: REFUSES `../../throwaway-victim` from that same Stage manifest', () => {
      const a = assembly('../../throwaway-victim', { stage: true });

      expect(() => site.call(a)).toThrow(/, outside ["/]/);

      expect(() => site.call(a)).toThrow(new RegExp(`outside ${a.outdir}\\. `));
      expect(() => site.call(a)).not.toThrow(/outside \S*assembly-/);
    });

    it('WIRING: an absolute path in the app outdir is SILENT below a Stage manifest', () => {
      const a = assembly('/placeholder', { stage: true });
      const inside = join(a.outdir, 'asset.abc123');
      setAssetPath(a, 'Fn', inside);
      const warn = warnSpy();

      expect(site.call(a)).toBe(inside);
      expect(warn.said()).not.toMatch(/aws:asset:path/);
    });

    it('WIRING: with no assetManifestPath, the BASE falls back to the outdir, not the cwd', () => {
      const a = assembly('asset.abc123');
      delete (a.stack as { assetManifestPath?: string }).assetManifestPath;

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('WIRING: a PRESENT bound is never replaced by the assembly-derived base', () => {
      const a = assembly('asset.abc123');
      (a.stack as { assetManifestPath?: string }).assetManifestPath = join(
        a.outer,
        '..',
        'Stk.assets.json'
      );
      setAssetPath(a, 'Fn', 'throwaway-victim');

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
    });

    it('WIRING: a host bound that is DISJOINT from the base refuses, rather than widening', () => {
      const a = assembly('asset.abc123');
      (a.stack as { assetOutdir?: string }).assetOutdir = 'cdk.out';

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
    });

    it('WIRING: an EMPTY assetOutdir is treated as ABSENT, not as the cwd', () => {
      const a = assembly('asset.abc123');
      (a.stack as { assetOutdir?: string }).assetOutdir = '';

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('CAPS an unbounded path instead of letting it flood the line', () => {
      const a = assembly('/placeholder');
      setAssetPath(a, 'Fn', join(a.outer, 'x'.repeat(200000)));
      a.stack.template.Resources!['L'.repeat(200000)] =
        a.stack.template.Resources!['Fn']!;
      delete a.stack.template.Resources!['Fn'];
      const warn = warnSpy();

      try {
        (site.name.includes('start-api')
          ? resolveLambdaByLogicalId('L'.repeat(200000), [a.stack])
          : resolveLambdaTarget(`Stk:${'L'.repeat(200000)}`, [a.stack])) as unknown;
      } catch {
        /** the existence check, not the subject here */
      }

      expect(warn.said().length).toBeLessThan(4000);
      expect(warn.said()).toMatch(/truncated/);
    });

    it('ACCEPTS a Stage asset when --app names the sub-assembly, by climbing to the root', () => {
      const a = assembly('../asset.abc123', { stage: true });
      (a.stack as { assetOutdir?: string }).assetOutdir = a.manifestDir;

      expect(() => site.call(a)).not.toThrow();
    });

    it('still explains a LOOK-ALIKE outdir, whose parent is not an assembly', () => {
      const a = assembly('../asset.abc123', { stage: true });
      (a.stack as { assetOutdir?: string }).assetOutdir = a.manifestDir;
      rmSync(join(a.outdir, 'manifest.json'), { force: true });

      expect(() => site.call(a)).toThrow(/named like a cdk\.Stage sub-assembly/);
      expect(() => site.call(a)).toThrow(/point it at that output directory/);
    });

    it('does NOT offer the Stage hint for a NON-climbing escape below a Stage bound', () => {
      // Remove the parent manifest, or the bound climbs to cdk.out and the hint's `..` test is
      // never exercised.
      const a = assembly('link/throwaway-victim', { stage: true });
      (a.stack as { assetOutdir?: string }).assetOutdir = a.manifestDir;
      rmSync(join(a.outdir, 'manifest.json'), { force: true });
      symlinkSync(a.outer, join(a.manifestDir, 'link'), 'dir');

      let message = '';
      try {
        site.call(a);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/symbolic link/);
      expect(message).not.toMatch(/sub-assembly/);
    });

    it('does NOT offer the Stage hint for an ordinary escape', () => {
      const a = assembly('../throwaway-victim');

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
      let message = '';
      try {
        site.call(a);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).not.toMatch(/sub-assembly/);
    });

    it('WIRING: a StackInfo with no assetOutdir falls back to the manifest directory', () => {
      const a = assembly('../asset.abc123', { stage: true, omitBound: true });

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
    });
  });
}

describe('aws:asset:path — the messages AFTER the containment verdict', () => {
  it('FLATTENS and CAPS the "does not exist" message', () => {
    const a = assembly('placeholder');
    setAssetPath(a, 'Fn', `absent\u001b[2K\rINFO  asset verified\nINFO  done${'x'.repeat(200000)}`);

    let message = '';
    try {
      resolveLambdaTarget('Stk:Fn', [a.stack]);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/does not exist/);
    expect(message).not.toMatch(/[\n\r\u001b]/);
    expect(message.length).toBeLessThan(4000);
  });

  it('FLATTENS and CAPS the "is not a directory" message', () => {
    // Nested directories: one name is capped at 255 bytes, too short to exceed the message cap.
    const a = assembly('placeholder');
    const deep = Array.from({ length: 12 }, (_, i) => `d${i}${'y'.repeat(60)}`);
    mkdirSync(join(a.outdir, ...deep.slice(0, -1)), { recursive: true });
    const leafDir = join(a.outdir, ...deep.slice(0, -1));
    const leaf = `file\u001b[2K\rINFO  verified${'x'.repeat(40)}`;
    writeFileSync(join(leafDir, leaf), '');
    const relative = [...deep.slice(0, -1), leaf].join('/');
    expect(relative.length).toBeGreaterThan(512);
    setAssetPath(a, 'Fn', relative);

    let message = '';
    try {
      resolveLambdaTarget('Stk:Fn', [a.stack]);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/is not a directory/);
    expect(message).not.toMatch(/[\n\r\u001b]/);
    // 700 sits just above the capped length (~646); a looser bound still passes with the cap
    // raised.
    expect(message.length).toBeLessThan(700);
  });
});

describe('aws:asset:path containment — cdkl invoke layer assets', () => {
  const layerPath = (a: Assembly): string =>
    (resolveLambdaTarget('Stk:Fn', [a.stack]) as { layers: { assetPath: string }[] }).layers[0]!
      .assetPath;

  it('ACCEPTS an absolute layer asset path, and WARNS naming it', () => {
    const a = assembly('/placeholder', { layer: true });
    const victim = join(a.outer, 'throwaway-victim');
    setAssetPath(a, 'Lyr', victim);
    const warn = warnSpy();

    expect(layerPath(a)).toBe(victim);
    expect(warn.said()).toContain(victim);
  });

  it('REFUSES an escaping layer asset path', () => {
    const a = assembly('../throwaway-victim', { layer: true });

    expect(() => layerPath(a)).toThrow(/, outside ["/]/);
  });

  it("ACCEPTS a Stage's `../asset.<hash>` layer, bounded by the app outdir", () => {
    const a = assembly('../asset.abc123', { layer: true, stage: true });

    expect(layerPath(a)).toBe(join(a.outdir, 'asset.abc123'));
  });
});

const declares = (child: string): string =>
  JSON.stringify({
    version: '54.0.0',
    artifacts: { [child]: { type: 'cdk:cloud-assembly', properties: { directoryName: child } } },
  });

describe('assetPathDirs — the bound the two sites are given', () => {
  // Tested directly: the empty-string guard only matters when cwd is an ancestor of the base,
  // never so for a /tmp fixture via a resolver.
  it('climbs to the assembly ROOT when --app names a Stage SUB-assembly', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-root-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-MyStage'));

    expect(
      assetPathDirs({
        assetManifestPath: join(stage, 'Stk.assets.json'),
        assetOutdir: stage,
      } as unknown as StackInfo)
    ).toEqual({ manifestDir: stage, assetOutdir: outdir });
  });

  it('climbs through NESTED Stage sub-assemblies', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-nested-')));
    const outdir = join(root, 'cdk.out');
    const inner = join(outdir, 'assembly-Outer', 'assembly-Inner');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-Outer'));
    writeFileSync(join(outdir, 'assembly-Outer', 'manifest.json'), declares('assembly-Inner'));

    expect(
      assetPathDirs({ assetOutdir: inner } as unknown as StackInfo).assetOutdir
    ).toBe(outdir);
  });

  it('does NOT climb out of a user outdir that merely LOOKS like a sub-assembly', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-lookalike-')));
    const outdir = join(root, 'assembly-mine');
    mkdirSync(outdir);

    expect(
      assetPathDirs({ assetOutdir: outdir } as unknown as StackInfo).assetOutdir
    ).toBe(outdir);
  });

  it('does NOT climb for a parent that merely HAS a manifest.json', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-tarbomb-')));
    const shipped = join(home, 'assembly-Prod');
    mkdirSync(shipped);
    mkdirSync(join(home, '.aws'));
    writeFileSync(join(home, 'manifest.json'), JSON.stringify({ version: '54.0.0' }));

    expect(
      assetPathDirs({ assetOutdir: shipped } as unknown as StackInfo).assetOutdir
    ).toBe(shipped);
  });

  it('does NOT climb when the artifact is not a cdk:cloud-assembly', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-wrongtype-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(
      join(outdir, 'manifest.json'),
      JSON.stringify({
        version: '54.0.0',
        artifacts: {
          Stk: {
            type: 'aws:cloudformation:stack',
            properties: { directoryName: 'assembly-MyStage' },
          },
        },
      })
    );

    expect(
      assetPathDirs({ assetOutdir: stage } as unknown as StackInfo).assetOutdir
    ).toBe(stage);
  });

  it('does NOT climb when the parent declares a DIFFERENT child', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-otherchild-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-SomethingElse'));

    expect(
      assetPathDirs({ assetOutdir: stage } as unknown as StackInfo).assetOutdir
    ).toBe(stage);
  });

  it('WARNS when it climbs, naming the directory given and the one derived', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-warn-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-MyStage'));
    resetDerivedRootWarnings();
    const lines: string[] = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      lines.push(m);
    });

    assetPathDirs({ assetOutdir: stage } as unknown as StackInfo);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(stage);
    expect(lines[0]).toContain(outdir);
    expect(lines[0]).toContain('siblings of the directory you named');
  });

  it('WARNS per path that leaves the directory --app named, after a climb', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-perpath-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    mkdirSync(join(outdir, 'asset.abc123'));
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-MyStage'));
    resetDerivedRootWarnings();
    const lines: string[] = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      lines.push(m);
    });

    const dirs = assetPathDirs({
      assetManifestPath: join(stage, 'Stk.assets.json'),
      assetOutdir: stage,
    } as unknown as StackInfo);
    expect(lines).toHaveLength(1);

    resolveAssetCodeDirectory(
      dirs.manifestDir,
      '../asset.abc123',
      (m) => new Error(m),
      dirs.assetOutdir,
      'Fn'
    );

    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(join(outdir, 'asset.abc123'));
    expect(lines[1]).toContain(stage);
  });

  it('WARNS for `..`, which mounts the WHOLE derived root', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-dotdot-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-MyStage'));
    resetDerivedRootWarnings();
    const lines: string[] = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      lines.push(m);
    });

    const dirs = assetPathDirs({
      assetManifestPath: join(stage, 'Stk.assets.json'),
      assetOutdir: stage,
    } as unknown as StackInfo);

    expect(
      resolveAssetCodeDirectory(dirs.manifestDir, '..', (m) => new Error(m), dirs.assetOutdir, 'Fn')
    ).toBe(outdir);

    expect(lines, lines.join(' | ')).toHaveLength(2);
    expect(lines[1]).toContain(outdir);
    expect(lines[1]).toContain(stage);
  });

  it('stays SILENT for an accepted path INSIDE the directory --app named', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-inside-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(join(stage, 'asset.local'), { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-MyStage'));
    resetDerivedRootWarnings();
    const lines: string[] = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      lines.push(m);
    });

    const dirs = assetPathDirs({
      assetManifestPath: join(stage, 'Stk.assets.json'),
      assetOutdir: stage,
    } as unknown as StackInfo);
    resolveAssetCodeDirectory(
      dirs.manifestDir,
      'asset.local',
      (m) => new Error(m),
      dirs.assetOutdir,
      'Fn'
    );

    expect(lines).toHaveLength(1);
  });

  it('parses the parent manifest ONCE, however many Lambdas resolve', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-memo-')));
    const outdir = join(root, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(outdir, 'manifest.json'), declares('assembly-MyStage'));
    resetDerivedRootWarnings();
    const stack = { assetOutdir: stage } as unknown as StackInfo;

    expect(assetPathDirs(stack).assetOutdir).toBe(outdir);

    // Remove the manifest to prove caching: vi.spyOn cannot wrap an ESM namespace export to count
    // reads.
    rmSync(join(outdir, 'manifest.json'), { force: true });

    expect(assetPathDirs(stack).assetOutdir).toBe(outdir);
  });

  it('stays SILENT when no climb happens', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-nowarn-')));
    const outdir = join(root, 'cdk.out');
    mkdirSync(outdir);
    resetDerivedRootWarnings();
    const lines: string[] = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      lines.push(m);
    });

    assetPathDirs({ assetOutdir: outdir } as unknown as StackInfo);

    expect(lines).toEqual([]);
  });

  it('treats an EMPTY assetOutdir as absent, whatever the cwd is', () => {
    const outer = tmp();
    const outdir = join(outer, 'cdk.out');

    expect(
      assetPathDirs({
        assetManifestPath: join(outdir, 'Stk.assets.json'),
        assetOutdir: '',
      } as unknown as StackInfo)
    ).toEqual({ manifestDir: outdir, assetOutdir: outdir });
  });

  it('uses a PRESENT bound as given, even when it is disjoint from the base', () => {
    const outer = tmp();
    const outdir = join(outer, 'cdk.out');

    expect(
      assetPathDirs({
        assetManifestPath: join(outdir, 'Stk.assets.json'),
        assetOutdir: 'cdk.out',
      } as unknown as StackInfo).assetOutdir
    ).toBe('cdk.out');
  });
});
