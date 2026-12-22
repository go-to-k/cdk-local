import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EMULATOR_SOURCE = path.join(
  __dirname,
  '../../../src/cli/commands/ecs-service-emulator.ts'
);

// Keep this import at module scope: inside `it()`, the slow module load counts against the 5s
// testTimeout.
const { enforceStrictOverrides } = await import(
  '../../../src/cli/commands/ecs-service-emulator.js'
);
const { LocalStartServiceError } = await import('../../../src/utils/error-handler.js');

describe('ecs-service-emulator image-override engine binding (issue #238)', () => {
  it('imports `parseImageOverrideFlags` + `resolveImageOverrides` + `runImageOverrideBuilds` from the engine module', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /from\s+['"]\.\.\/\.\.\/local\/image-override-engine\.js['"]/
    );
    expect(source).toMatch(/parseImageOverrideFlags/);
    expect(source).toMatch(/resolveImageOverrides/);
    expect(source).toMatch(/runImageOverrideBuilds/);
  });

  it('boot path calls `resolveAndBuildImageOverrides` before threading per-target tags into `bootOneTarget`', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const resolveIdx = source.indexOf('await buildImageOverrides(');
    const bootCallIdx = source.indexOf('imageOverrideTags.get(pt.boot.target)');
    expect(resolveIdx, 'buildImageOverrides call missing').toBeGreaterThan(-1);
    expect(bootCallIdx, 'bootOneTarget thread of imageOverrideTags missing').toBeGreaterThan(-1);
    expect(resolveIdx).toBeLessThan(bootCallIdx);
    expect(
      source.slice(resolveIdx, bootCallIdx + 'imageOverrideTags.get(pt.boot.target)'.length)
    ).toMatch(/await bootOneTarget\(/);
  });

  it('reloadAllServices accepts and threads `imageOverrideTags` into rollOneTarget', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    expect(body).toMatch(/imageOverrideTags:\s*ReadonlyMap<string,\s*string>/);
    expect(body).toMatch(/imageOverrideTags\.get\(newBoot\.target\)/);
  });

  it('reload-skip guard carves out overridden targets (regression: #241-B1)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    const guardRegion = body.match(
      /if \(\s*verdict\.kind === 'rebuild'[\s\S]*?!isLocalCdkAssetImage\(controller\.service\)[\s\S]*?!imageOverrideTags\.has\(newBoot\.target\)[\s\S]*?\) \{[\s\S]*?Reload skipped/
    );
    expect(
      guardRegion,
      'reload-skip guard missing the !imageOverrideTags.has(newBoot.target) carve-out'
    ).toBeTruthy();
  });

  it('watcher onChange forwards `imageOverrideTags` to reloadAllServices', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const watcherCall = source.match(
      /run:\s*\(changedPaths,\s*signal\)\s*=>\s*reloadAllServices\(\{[^}]*?imageOverrideTags[^}]*?\}\)/
    );
    expect(watcherCall, 'watcher onChange missing the imageOverrideTags thread').toBeTruthy();
  });
});

describe('reload-time --image-override rebuild (issue #262)', () => {
  it('resolveAndBuildImageOverrides returns BOTH `tags` and `overrides`, caller destructures both', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /Promise<\{\s*tags:\s*Map<string,\s*string>;\s*overrides:\s*ImageOverrideMap\s*\}>/
    );
    expect(source).toMatch(
      /\{\s*tags:\s*imageOverrideTags,\s*overrides:\s*imageOverrideMap\s*\}\s*=\s*await\s+buildImageOverrides\(/
    );
  });

  it('watcher onChange forwards `imageOverrideMap` to reloadAllServices alongside `imageOverrideTags`', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const watcherCall = source.match(
      /run:\s*\(changedPaths,\s*signal\)\s*=>\s*reloadAllServices\(\{[^}]*?imageOverrideMap[^}]*?\}\)/
    );
    expect(
      watcherCall,
      'watcher onChange missing the imageOverrideMap thread (issue #262)'
    ).toBeTruthy();
  });

  it('reloadAllServices accepts the `imageOverrideMap` param of type ImageOverrideMap', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    expect(body).toMatch(/imageOverrideMap:\s*ImageOverrideMap/);
  });

  it('reloadAllServices re-invokes runImageOverrideBuilds BEFORE the per-target roll loop', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    expect(body).toMatch(/for\s*\(\s*const\s+\[target,\s*entry\]\s+of\s+imageOverrideMap\.entries/);
    expect(body).toMatch(/await\s+runImageOverrideBuilds\(\s*new\s+Map\(\[\[target,\s*entry\]\]\),/);
    expect(body).toMatch(
      /runImageOverrideBuilds\(\s*new\s+Map\(\[\[target,\s*entry\]\]\),\s*new\s+Map\(\[\s*\[\s*target,\s*await\s+reloadPlatformFor\(\{[\s\S]*?livePlatform:\s*livePlatformForTarget\(perTarget,\s*target,\s*options\.platform\)/
    );
    const rebuildIdx = body.search(/await\s+runImageOverrideBuilds\(/);
    const rollLoopIdx = body.indexOf('for (const pt of perTarget)');
    expect(rebuildIdx, 'reload-time runImageOverrideBuilds call missing').toBeGreaterThan(-1);
    expect(rollLoopIdx, 'per-target roll loop missing').toBeGreaterThan(-1);
    expect(rebuildIdx).toBeLessThan(rollLoopIdx);
  });

  it('reload-time rebuild is wrapped in try/catch so one target failure does not abort siblings', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    const tryCatchRegion = body.match(
      /for\s*\(\s*const\s+\[target,\s*entry\]\s+of\s+imageOverrideMap\.entries[\s\S]*?try\s*\{[\s\S]*?runImageOverrideBuilds[\s\S]*?\}\s*catch\s*\(err\)\s*\{[\s\S]*?logger\.warn\(/
    );
    expect(
      tryCatchRegion,
      'reload-time rebuild try/catch + logger.warn missing'
    ).toBeTruthy();
  });

  it('reload-time rebuild does NOT re-fire interactive stages or orphan validator', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    expect(body).not.toMatch(/resolveImageOverrides\(/);
    expect(body).not.toMatch(/enforceImageOverrideOrphans\(/);
    expect(body).not.toMatch(/parseImageOverrideFlags\(/);
  });

  it('seeds the per-reload tags map from the boot-time map so a per-target rebuild failure preserves the old tag', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadFnRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadFnRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadFnRegion![0];
    expect(body).toMatch(/imageOverrideTags:\s*boottimeImageOverrideTags/);
    expect(body).toMatch(
      /const\s+imageOverrideTags\s*=\s*new\s+Map<string,\s*string>\(\s*boottimeImageOverrideTags\s*\)/
    );
  });
});

describe('enforceStrictOverrides (issue #238 strict-overrides guard, behavioral)', () => {
  it('throws LocalStartServiceError naming every uncovered target when strict=true', () => {
    expect(() => enforceStrictOverrides(true, ['AppService', 'AuthService'])).toThrow(
      LocalStartServiceError
    );
    try {
      enforceStrictOverrides(true, ['AppService', 'AuthService']);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(LocalStartServiceError);
      const msg = (err as Error).message;
      expect(msg).toContain('AppService');
      expect(msg).toContain('AuthService');
      expect(msg).toMatch(/2 pinned target\(s\)/);
      expect(msg).toMatch(/--image-override/);
    }
  });

  it('is a no-op when strict=false (even with uncovered targets)', () => {
    expect(() => enforceStrictOverrides(false, ['AppService'])).not.toThrow();
  });

  it('is a no-op when strict=true but no targets are uncovered', () => {
    expect(() => enforceStrictOverrides(true, [])).not.toThrow();
  });

  it('boot path calls enforceStrictOverrides AFTER the per-target uncovered scan', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const scanIdx = source.indexOf('uncoveredPinnedTargets.push');
    const enforceIdx = source.indexOf('enforceStrictOverrides(');
    expect(scanIdx, 'uncoveredPinnedTargets.push missing').toBeGreaterThan(-1);
    expect(enforceIdx, 'enforceStrictOverrides call missing').toBeGreaterThan(-1);
    expect(scanIdx).toBeLessThan(enforceIdx);
    expect(source).toMatch(
      /enforceStrictOverrides\(\s*options\.strictOverrides === true\s*,\s*uncoveredPinnedTargets\s*\)/
    );
  });
});

describe('enforceImageOverrideOrphans (issue #240 orphan validator, wiring)', () => {
  it('boot path calls enforceImageOverrideOrphans AFTER resolveImageOverrides (post-Stage 3 prompt)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const resolveIdx = source.indexOf('await resolveImageOverrides(');
    const enforceIdx = source.indexOf('enforceImageOverrideOrphans(');
    expect(resolveIdx, 'resolveImageOverrides call missing').toBeGreaterThan(-1);
    expect(enforceIdx, 'enforceImageOverrideOrphans call missing').toBeGreaterThan(-1);
    expect(resolveIdx).toBeLessThan(enforceIdx);
    expect(source).toMatch(
      /enforceImageOverrideOrphans\(\s*rawFlags\s*,\s*overrides\s*\)/
    );
  });

  it('boot-path short-circuit gates on rawFlags.perService.size === 0 (per-service typos must reach the orphan validator)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /pinnedTargets\.length === 0[\s\S]{0,400}rawFlags\.perService\.size === 0/
    );
  });
});

describe('addImageOverrideOptions wiring (issue #238)', () => {
  const SERVICE_SOURCE = path.join(
    __dirname,
    '../../../src/cli/commands/local-start-service.ts'
  );
  const ALB_SOURCE = path.join(__dirname, '../../../src/cli/commands/local-start-alb.ts');

  it('start-service composes addImageOverrideOptions inside its specific-options helper', () => {
    const source = readFileSync(SERVICE_SOURCE, 'utf-8');
    expect(source).toMatch(/addImageOverrideOptions/);
    const block = source.match(
      /export function addStartServiceSpecificOptions\(cmd: Command\): Command \{[\s\S]*?\}/
    );
    expect(block, 'addStartServiceSpecificOptions block missing').toBeTruthy();
    expect(block![0]).toMatch(/addImageOverrideOptions\(cmd\)/);
  });

  it('start-alb composes addImageOverrideOptions inside its specific-options helper', () => {
    const source = readFileSync(ALB_SOURCE, 'utf-8');
    expect(source).toMatch(/addImageOverrideOptions/);
    const block = source.match(
      /export function addAlbSpecificOptions\(cmd: Command\): Command \{[\s\S]*?\}/
    );
    expect(block, 'addAlbSpecificOptions block missing').toBeTruthy();
    expect(block![0]).toMatch(/addImageOverrideOptions\(cmd\)/);
  });
});

describe('ecs-service-emulator --image-override key canonicalization (issue #659)', () => {
  const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
  const start = source.indexOf('async function selectImageOverrides(');
  const helper = source.slice(start, source.indexOf('\n}\n', start));

  it('canonicalizes the parsed flags against the aliases of the pinned entries', () => {
    expect(start, 'selectImageOverrides missing').toBeGreaterThan(-1);
    expect(helper).toMatch(/pinnedAliases\.set\(entry\.target, entry\.aliases\)/);
    expect(helper).toMatch(
      /const rawFlags = canonicalizeImageOverrideKeys\(\s*parseImageOverrideFlags\(/
    );
    expect(helper.match(/parseImageOverrideFlags\(/g)).toHaveLength(1);
    expect(helper).toMatch(/pinnedAliases,\s*perTarget\s*\)/);
    expect(helper).toMatch(/resolveImageOverrides\(\{\s*rawFlags,/);
    expect(helper).toMatch(/enforceImageOverrideOrphans\(rawFlags, overrides\)/);
  });

  it('a soft-reload roll whose platform changed becomes a rebuild (#1038)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /verdict = promoteSoftReloadOnPlatformChange\(\s*verdict,\s*resolveEcsTaskPlatform\(newService\.task,\s*options\.platform\),\s*liveReplicaPlatform\(controller,\s*options\.platform\)\s*\)/
    );
    expect(source.indexOf('verdict = promoteSoftReloadOnPlatformChange(')).toBeLessThan(
      source.indexOf("if (verdict.kind === 'soft-reload') {\n      logger.info(")
    );
  });

  it('builds each override for the platform its service task runs as (#1038)', () => {
    expect(helper).toMatch(
      /resolveEcsTaskPlatform\(service\.task,\s*options\.platform\)[\s\S]*?return \{ overrides, platformByTarget \}/
    );
    expect(source).toMatch(/runImageOverrideBuilds\(overrides,\s*platformByTarget\)/);
  });

  it('enforces --strict-overrides before the override builds (and so before any boot)', () => {
    const strictIdx = helper.indexOf('enforceStrictOverrides(');
    expect(strictIdx, 'pre-boot enforceStrictOverrides missing').toBeGreaterThan(-1);
    expect(helper).not.toMatch(/await runImageOverrideBuilds\(/);
    expect(source.indexOf('await selectImageOverrides({')).toBeLessThan(
      source.indexOf('await buildImageOverrides(')
    );
    expect(helper.slice(strictIdx)).toMatch(/pinnedTargets\.filter\(\(t\) => !overrides\.has\(t\)\)/);
  });
});

describe('same-stack ECR image + --image-context wiring (issue #847)', () => {
  const source = readFileSync(EMULATOR_SOURCE, 'utf-8');

  it('bootOneTarget asserts image resolvability right after resolving, before any AWS call', () => {
    const resolveIdx = source.indexOf(
      'const service = resolveEcsServiceTarget(target, stacks, imageContext, {'
    );
    const assertIdx = source.indexOf('assertEcsTaskImagesResolvable(\n    service.task,');
    const assumeIdx = source.indexOf('const effectiveAssumeRole = resolveEcsAssumeRoleOption(options);');
    const crossStackIdx = source.indexOf('await stateProvider.buildCrossStackResolver(consumerRegion)');
    expect(resolveIdx).toBeGreaterThan(-1);
    expect(assertIdx, 'assertion call missing').toBeGreaterThan(resolveIdx);
    expect(assertIdx).toBeLessThan(crossStackIdx);
    expect(assertIdx).toBeLessThan(assumeIdx);
    expect(source.slice(assertIdx - 400, assertIdx)).toMatch(
      /find\(\(c\) => c\.essential\) \?\? service\.task\.containers\[0\]/
    );
  });

  it('threads options.imageContext into parseImageOverrideFlags', () => {
    expect(source).toMatch(
      /parseImageOverrideFlags\(\{[\s\S]*?imageContext:\s*options\.imageContext[\s\S]*?\}\)/
    );
  });
});
