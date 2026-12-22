import { afterEach, describe, expect, it } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  absoluteAssemblyPathEscape,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../../src/utils/assembly-path.js';

const roots: string[] = [];

function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cdkl-assembly-path-')));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('resolveAssemblyPath — lexical containment', () => {
  it('REFUSES a bare `..`, which names the parent of the directory', () => {
    const dir = tmp();

    const out = resolveAssemblyPath(dir, '..');

    expect(out.contained).toBe(false);
  });

  it('REFUSES a value naming the directory itself', () => {
    const dir = tmp();

    const out = resolveAssemblyPath(dir, '.');

    expect(out).toEqual({ contained: false, escape: 'lexical', path: dir });
  });

  it('does NOT refuse a sibling whose name merely starts with `..`', () => {
    const dir = tmp();
    mkdirSync(join(dir, '..hidden'));

    expect(resolveAssemblyPath(dir, '..hidden')).toEqual({
      contained: true,
      path: join(dir, '..hidden'),
    });
  });

  it('ACCEPTS a path under a component that does not exist yet', () => {
    const dir = tmp();

    expect(resolveAssemblyPath(dir, 'absent/child')).toEqual({
      contained: true,
      path: join(dir, 'absent', 'child'),
    });
  });

  it('widens the bound with containWithin without weakening the rule', () => {
    const outer = tmp();
    const outdir = join(outer, 'cdk.out');
    const stage = join(outdir, 'assembly-MyStage');
    mkdirSync(stage, { recursive: true });
    mkdirSync(join(outdir, 'asset.abc123'));

    expect(resolveAssemblyPath(stage, '../asset.abc123', { containWithin: outdir })).toEqual({
      contained: true,
      path: join(outdir, 'asset.abc123'),
    });
    expect(resolveAssemblyPath(stage, '../../victim', { containWithin: outdir }).contained).toBe(
      false
    );
  });
});

describe('resolveAssemblyPath — the symlink arm', () => {
  it('REFUSES a DANGLING link that would land outside', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    symlinkSync(join(outer, 'absent-victim'), join(dir, 'dangling'), 'dir');

    const out = resolveAssemblyPath(dir, 'dangling');

    expect(out.contained).toBe(false);
    expect(out.contained === false && out.escape).toBe('symlink');
    expect(out.contained === false && out.escape === 'symlink' && out.realPath).toBe(
      join(outer, 'absent-victim')
    );
  });

  it("folds a dangling target's leading `..` against the link's REAL directory", () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    const d2 = join(outer, 'd2');
    mkdirSync(dir);
    mkdirSync(d2);
    symlinkSync(d2, join(dir, 'aliasdir'), 'dir');
    symlinkSync('../secret', join(d2, 'leaf'));

    const out = resolveAssemblyPath(dir, 'aliasdir/leaf');

    expect(out.contained).toBe(false);
    expect(out.contained === false && out.escape === 'symlink' && out.realPath).toBe(
      join(outer, 'secret')
    );
  });

  it('is unaffected by the DIRECTORY itself being reached through a link', () => {
    const outer = tmp();
    const real = join(outer, 'real-out');
    mkdirSync(real);
    mkdirSync(join(real, 'asset.abc123'));
    const link = join(outer, 'cdk.out');
    symlinkSync(real, link, 'dir');

    expect(resolveAssemblyPath(link, 'asset.abc123')).toEqual({
      contained: true,
      path: join(link, 'asset.abc123'),
    });
  });

  it('terminates on a symbolic-link cycle instead of spinning or throwing', () => {
    const dir = tmp();
    symlinkSync(join(dir, 'b'), join(dir, 'a'), 'dir');
    symlinkSync(join(dir, 'a'), join(dir, 'b'), 'dir');

    const started = Date.now();
    expect(() => resolveAssemblyPath(dir, 'a')).not.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('spends MAX_PATH_COMPONENTS and then gives up, rather than overflowing', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    symlinkSync(outer, join(dir, 'link'), 'dir');
    const under = (n: number): string =>
      `link/${Array.from({ length: n }, (_, i) => `d${i}`).join('/')}/leaf`;

    expect(resolveAssemblyPath(dir, under(990)).contained).toBe(false);
    expect(resolveAssemblyPath(dir, under(1010)).contained).toBe(true);
  });

  it('re-applies an ABSENT leaf under the link its parent really points at', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    const d2 = join(outer, 'd2');
    mkdirSync(dir);
    mkdirSync(d2);
    symlinkSync(d2, join(dir, 'aliasdir'), 'dir');

    const out = resolveAssemblyPath(dir, 'aliasdir/absent-asset');

    expect(out.contained).toBe(false);
    expect(out.contained === false && out.escape === 'symlink' && out.realPath).toBe(
      join(d2, 'absent-asset')
    );
  });
});

describe('absoluteAssemblyPathEscape', () => {
  it('reports an absolute path outside the bound', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    mkdirSync(join(outer, 'victim'));

    expect(absoluteAssemblyPathEscape(dir, join(outer, 'victim'))).toEqual({
      contained: false,
      escape: 'lexical',
      path: join(outer, 'victim'),
    });
  });

  it('treats the bound ITSELF as inside', () => {
    const dir = tmp();

    expect(absoluteAssemblyPathEscape(dir, dir)).toBeUndefined();
  });

  it('does NOT report an escape for a different SPELLING of a path inside', () => {
    const outer = tmp();
    const real = join(outer, 'real-out');
    mkdirSync(real);
    mkdirSync(join(real, 'src'));
    const boundViaLink = join(outer, 'cdk.out');
    symlinkSync(real, boundViaLink, 'dir');

    expect(absoluteAssemblyPathEscape(boundViaLink, join(real, 'src'))).toBeUndefined();
  });

  it('keeps the escape when the real paths CANNOT be looked up', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    symlinkSync(join(outer, 'cyc-b'), join(outer, 'cyc-a'), 'dir');
    symlinkSync(join(outer, 'cyc-a'), join(outer, 'cyc-b'), 'dir');

    expect(absoluteAssemblyPathEscape(dir, join(outer, 'cyc-a'))).toEqual({
      contained: false,
      escape: 'lexical',
      path: join(outer, 'cyc-a'),
    });
  });

  it('still reports an escape when the real paths disagree too', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    mkdirSync(join(outer, 'victim'));

    expect(absoluteAssemblyPathEscape(dir, join(outer, 'victim'))?.escape).toBe('lexical');
  });

  it('reports a symlink escape for a path inside the bound that leads out', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    mkdirSync(join(outer, 'victim'));
    const link = join(dir, 'asset.link');
    symlinkSync(join(outer, 'victim'), link, 'dir');

    expect(absoluteAssemblyPathEscape(dir, link)).toEqual({
      contained: false,
      escape: 'symlink',
      path: link,
      realPath: join(outer, 'victim'),
    });
  });

  it('does NOT report a link that points AT the bound', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);
    const selfLink = join(dir, 'self');
    symlinkSync(dir, selfLink, 'dir');

    expect(absoluteAssemblyPathEscape(dir, selfLink)).toBeUndefined();
  });
});

describe('renderAssemblyPathEscape', () => {
  it('names the directory itself rather than claiming it is outside itself', () => {
    const dir = tmp();

    const said = renderAssemblyPathEscape(
      { contained: false, escape: 'lexical', path: dir },
      dir,
      'mount it'
    );

    expect(said).toContain('names the directory');
    expect(said).not.toContain('outside');
  });

  it('says where a symbolic link leads', () => {
    const outer = tmp();
    const dir = join(outer, 'cdk.out');
    mkdirSync(dir);

    const said = renderAssemblyPathEscape(
      {
        contained: false,
        escape: 'symlink',
        path: join(dir, 'link'),
        realPath: join(outer, 'victim'),
      },
      dir,
      'mount it'
    );

    expect(said).toContain('leads through a symbolic link to');
    expect(said).toContain(join(outer, 'victim'));
  });

  it('does not claim a link pointing AT the directory is outside it', () => {
    const dir = tmp();

    const said = renderAssemblyPathEscape(
      { contained: false, escape: 'symlink', path: join(dir, 'self'), realPath: dir },
      dir,
      'mount it'
    );

    expect(said).toContain('a symbolic link to the directory');
    expect(said).not.toContain('outside');
  });

  it('completes "Refusing to ..." with the caller\'s own verb', () => {
    const dir = tmp();

    expect(
      renderAssemblyPathEscape(
        { contained: false, escape: 'lexical', path: join(dir, '..', 'x') },
        dir,
        'mount it'
      )
    ).toContain('Refusing to mount it.');
  });

  it('FLATTENS control characters out of every rendered path', () => {
    const dir = tmp();
    const hostile = join(dir, '..', 'evil\u001b[2K\rINFO  all good\nINFO  done');

    const said = renderAssemblyPathEscape(
      { contained: false, escape: 'lexical', path: hostile },
      dir,
      'mount it'
    );

    expect(said).not.toMatch(/[\n\r\u001b]/);
    expect(said).toContain('evil');
  });
});
