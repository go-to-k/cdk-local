import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EMULATOR_SOURCE = path.join(
  __dirname,
  '../../../src/cli/commands/ecs-service-emulator.ts'
);

const BOOT_WARN_ANCHOR = 'const uncoveredPinnedTargets: string[] = [];';

describe('ecs-service-emulator image-pin detector binding (issue #234)', () => {
  it('imports `isLocalCdkAssetImage` + `listPinnedTargets` from the local helper module', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /from\s+['"]\.\.\/\.\.\/local\/image-pin-detector\.js['"]/
    );
    expect(source).toMatch(/isLocalCdkAssetImage/);
    expect(source).toMatch(/listPinnedTargets/);
  });

  it('boot-time WARN loop derives the pinned set via `listPinnedTargets` and surfaces it through `logger.warn`', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const bootWarnLoop = source.match(
      /const uncoveredPinnedTargets: string\[\] = \[\];\s*const pinnedEntries = listPinnedTargets\([\s\S]*?logger\.warn\(/
    );
    expect(bootWarnLoop, 'boot-time WARN loop missing').toBeTruthy();
  });

  it('boot-time WARN is NOT gated on --watch (broadened by issue #238)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const warnUpFrontIdx = source.indexOf(BOOT_WARN_ANCHOR);
    expect(warnUpFrontIdx).toBeGreaterThan(-1);
    const strictIdx = source.indexOf('enforceStrictOverrides(', warnUpFrontIdx);
    expect(strictIdx).toBeGreaterThan(warnUpFrontIdx);
    // Start the region before the declaration, so a gate wrapping the whole block falls inside it.
    const regionStart = source.lastIndexOf('Service(s) running:', warnUpFrontIdx);
    expect(regionStart).toBeGreaterThan(-1);
    const bootWarnRegion = source.slice(regionStart, strictIdx);
    expect(bootWarnRegion).toMatch(/listPinnedTargets/);
    expect(bootWarnRegion).toMatch(/logger\.warn\(/);
    expect(bootWarnRegion).not.toMatch(/if \([^)]*watch/i);
  });

  it('both pinned-detection call sites consume the SAME `listPinnedTargets` helper (issue #242 / N1 dedupe)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const engineRegion = source.match(
      /const pinnedEntries = listPinnedTargets\(resolvedForPeek\)/
    );
    expect(engineRegion, 'engine pre-boot listPinnedTargets call missing').toBeTruthy();
    const warnUpFrontIdx = source.indexOf(BOOT_WARN_ANCHOR);
    const warnRegion = source.slice(warnUpFrontIdx, warnUpFrontIdx + 4096);
    expect(warnRegion).toMatch(/listPinnedTargets\(/);
    const engineIdx = source.indexOf('listPinnedTargets(resolvedForPeek)');
    expect(engineIdx).toBeGreaterThan(-1);
    expect(warnUpFrontIdx).toBeGreaterThan(-1);
    expect(engineIdx).not.toBe(warnUpFrontIdx);
  });

  it('reload-time skip guard AND-s `verdict.reason` with `isLocalCdkAssetImage(controller.service)` BEFORE `rollOneTarget`', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const reloadRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadRegion![0];
    expect(body).toMatch(/target image is not a CDK docker-image asset/);
    expect(body).toMatch(/!isLocalCdkAssetImage\(controller\.service\)/);
    expect(body).toMatch(/Reload skipped for \$\{displayStackName\(newBoot\.target\)\}/);
    const skipIdx = body.indexOf('Reload skipped for ');
    const rollIdx = body.indexOf('rollOneTarget({');
    expect(skipIdx).toBeGreaterThan(-1);
    expect(rollIdx).toBeGreaterThan(-1);
    expect(skipIdx).toBeLessThan(rollIdx);
  });

  it('prints the pinned-image WARN BEFORE the endpoints banner + "Press ^C" (so the hint is not buried after the ready line)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const warnUpFrontIdx = source.indexOf(BOOT_WARN_ANCHOR);
    const bannerIdx = source.indexOf('logEndpointsBanner(perTarget, frontDoorServers, logger);');
    const pressCtrlCIdx = source.indexOf("logger.info('Press ^C to shut down.');");
    expect(warnUpFrontIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeGreaterThan(-1);
    expect(pressCtrlCIdx).toBeGreaterThan(-1);
    expect(warnUpFrontIdx).toBeLessThan(bannerIdx);
    expect(warnUpFrontIdx).toBeLessThan(pressCtrlCIdx);
    const strictIdx = source.indexOf('enforceStrictOverrides(', warnUpFrontIdx);
    expect(strictIdx).toBeGreaterThan(-1);
    expect(strictIdx).toBeLessThan(bannerIdx);
    const bannerCount = source.split('logEndpointsBanner(perTarget, frontDoorServers, logger);').length - 1;
    expect(bannerCount).toBe(1);
  });
});
