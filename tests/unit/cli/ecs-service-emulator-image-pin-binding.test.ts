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

/**
 * Issue #234 site-level binding test (per
 * `feedback_site_level_binding_test.md`).
 *
 * `isLocalCdkAssetImage` / `describePinnedImageUri` (in
 * `src/local/image-pin-detector.ts`) are consumed at TWO sites inside
 * `ecs-service-emulator.ts`:
 *
 *   1. The boot-time `--watch` warn loop (runs once after every target
 *      has booted, before the file watcher is wired) — surfaces a per-
 *      target WARN naming the deployed-registry URI when the image is
 *      pinned.
 *   2. The reload-time skip guard inside `reloadAllServices` — emits
 *      `Reload skipped for '<target>' (no-op)...` and `continue`s past
 *      `rollOneTarget` when the classifier verdict says
 *      `'target image is not a CDK docker-image asset'`.
 *
 * The helper has its own unit coverage in
 * `tests/unit/local/image-pin-detector.test.ts`, but neither caller is
 * exercised by an emulator-level vitest (booting `runEcsServiceEmulator`
 * end-to-end would require docker + a real ECS template). This source-
 * grep test pins the bindings so a refactor that silently re-inlines
 * the image-kind check on one side (or drops one) surfaces here instead
 * of shipping a regressed `--watch` no-op symptom that issue #234
 * documented.
 */
describe('ecs-service-emulator image-pin detector binding (issue #234)', () => {
  it('imports `isLocalCdkAssetImage` + `listPinnedTargets` from the local helper module', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /from\s+['"]\.\.\/\.\.\/local\/image-pin-detector\.js['"]/
    );
    // `isLocalCdkAssetImage` is still consumed by the reload-time skip
    // guard in `reloadAllServices` (issue #234), and `listPinnedTargets`
    // is the issue #242 / N1 dedupe consumed by both the override
    // engine's pre-boot peek + the post-boot WARN loop. The detector
    // module also exports `describePinnedImageUri`, but the emulator no
    // longer imports it directly — every call site now flows through
    // `listPinnedTargets`.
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
    // Start before the declaration, so a gate wrapping the whole block is inside the region.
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
    // The skip guard MUST live between the classifier's verdict assignment
    // and the `await rollOneTarget(...)` call in `reloadAllServices`. As
    // refined by the #237 review (PR feedback), the guard ANDs the
    // verdict reason with `!isLocalCdkAssetImage(controller.service)` so
    // degradation / race cases where the classifier defaults to
    // `rebuild` but the booted controller's image IS a CDK asset
    // (manifest race, missing asset hash, executable-mode asset, etc.)
    // do NOT trip a misleading "image pinned to deployed registry" skip.
    const reloadRegion = source.match(
      /async function reloadAllServices\(args:[\s\S]*?logger\.info\('Reload complete\.'\);/
    );
    expect(reloadRegion, 'reloadAllServices body missing').toBeTruthy();
    const body = reloadRegion![0];
    expect(body).toMatch(/target image is not a CDK docker-image asset/);
    expect(body).toMatch(/!isLocalCdkAssetImage\(controller\.service\)/);
    expect(body).toMatch(/Reload skipped for \$\{displayStackName\(newBoot\.target\)\}/);
    // Ordering: the skip log + `continue` MUST appear before the
    // `rollOneTarget` call so the no-op pre-empts the rolling primitive.
    const skipIdx = body.indexOf('Reload skipped for ');
    const rollIdx = body.indexOf('rollOneTarget({');
    expect(skipIdx).toBeGreaterThan(-1);
    expect(rollIdx).toBeGreaterThan(-1);
    expect(skipIdx).toBeLessThan(rollIdx);
  });

  it('prints the pinned-image WARN BEFORE the endpoints banner + "Press ^C" (so the hint is not buried after the ready line)', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    // The pin WARN's whole purpose (issue #234) is to tell the user that
    // local source edits will not take effect BEFORE they spend time saving
    // files. Emitting it AFTER `logEndpointsBanner` + "Press ^C to shut down"
    // buries it below the ready line, where the user only notices it once
    // they've already started iterating. The boot-time WARN loop must come
    // first; the endpoints banner + "Press ^C" land at the very bottom.
    const warnUpFrontIdx = source.indexOf(BOOT_WARN_ANCHOR);
    const bannerIdx = source.indexOf('logEndpointsBanner(perTarget, frontDoorServers, logger);');
    const pressCtrlCIdx = source.indexOf("logger.info('Press ^C to shut down.');");
    expect(warnUpFrontIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeGreaterThan(-1);
    expect(pressCtrlCIdx).toBeGreaterThan(-1);
    // WARN region comes first; banner + "Press ^C" come after.
    expect(warnUpFrontIdx).toBeLessThan(bannerIdx);
    expect(warnUpFrontIdx).toBeLessThan(pressCtrlCIdx);
    // The banner also lands AFTER the strict-overrides guard, so a
    // `--strict-overrides` failure throws before the misleading "Press ^C".
    const strictIdx = source.indexOf('enforceStrictOverrides(', warnUpFrontIdx);
    expect(strictIdx).toBeGreaterThan(-1);
    expect(strictIdx).toBeLessThan(bannerIdx);
    // There is exactly one boot-stream banner call (it was MOVED, not copied).
    const bannerCount = source.split('logEndpointsBanner(perTarget, frontDoorServers, logger);').length - 1;
    expect(bannerCount).toBe(1);
  });
});
