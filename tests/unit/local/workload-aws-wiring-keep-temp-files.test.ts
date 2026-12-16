import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

const {
  resetWorkloadAwsWiringForTest,
  resolveWorkloadAwsWiring,
  setActiveWorkloadAwsWiring,
  sweepStaleResignDirs,
  STALE_RESIGN_DIR_AGE_MS,
} = await import('../../../src/local/workload-aws-wiring.js');
const { KEPT_TEMP_DIR_MARKER, removeKeptWorkloadTempDir } = await import(
  '../../../src/local/workload-temp-dirs.js'
);
const { findRealAwsExceptions } = await import('../../../src/local/aws-emulator-mixed-mode.js');
const { createMixedModeTlsMaterials } = await import('../../../src/local/mixed-mode-tls.js');
const { setEmbedConfig } = await import('../../../src/local/embed-config.js');
const { displayUntrustedValue } = await import('../../../src/utils/assembly-path.js');

type Wiring = Awaited<ReturnType<typeof resolveWorkloadAwsWiring>>;

const EMU_CA = createMixedModeTlsMaterials().caCertPem;
const TRUSTSTORE = Buffer.from([0x30, 0x82, 0x01, 0x00, 0xde, 0xad, 0xbe, 0xef]);
const healthy = async (): Promise<undefined> => undefined;
const noQueueUrls = async (): Promise<undefined> => undefined;

const realTmpdir = tmpdir();
const savedTmpdir = process.env['TMPDIR'];
const savedTemp = process.env['TEMP'];
let home: string;
/** This test's own TMPDIR: the wiring writes there, and the sweep reads only there. */
let tmp: string;

function writeEmulatorRun(port: number): void {
  const dir = path.join(home, '.aws', 'emulator', String(port));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'ca.pem'), EMU_CA, { mode: 0o600 });
  writeFileSync(path.join(dir, 'truststore.p12'), TRUSTSTORE, { mode: 0o600 });
  writeFileSync(
    path.join(dir, 'emulator_credentials'),
    `[default]\naws_access_key_id = EMULATOR0123456789AB\naws_secret_access_key = ${'A'.repeat(40)}\n`,
    { mode: 0o600 }
  );
}

const emulator = (port: number): Promise<Wiring> => {
  writeEmulatorRun(port);
  return resolveWorkloadAwsWiring({
    awsEmulator: `https://127.0.0.1:${port}`,
    env: {},
    homeDir: home,
    probeHealth: healthy,
    probeQueueUrls: noQueueUrls,
  });
};

/** Every wiring shape that writes temp files, one per temp-file writer. */
const SHAPES: Record<string, () => Promise<Wiring>> = {
  'forward with --ca-bundle': async () => {
    const ca = path.join(home, 'ca.pem');
    writeFileSync(ca, EMU_CA);
    return resolveWorkloadAwsWiring({ caBundle: ca, env: {}, homeDir: home });
  },
  'emulator (CA bundle, SQS sidecar config, rebuilt Java trust store)': () => emulator(9371),
  'emulator without the SQS sidecar (CA bundle, copied Java trust store)': async () => {
    setEmbedConfig({ cliName: 'host local' });
    return emulator(9373);
  },
  'mixed mode (CA bundle, re-signing config)': async () => {
    writeEmulatorRun(9372);
    return resolveWorkloadAwsWiring({
      awsEmulator: 'https://127.0.0.1:9372',
      realAwsExceptions: findRealAwsExceptions({ 'Stack/Fn': { AWS_ENDPOINT_URL_STS: 'real-aws' } }),
      env: {},
      homeDir: home,
      probeHealth: healthy,
    });
  },
};

/** Every host path a container or the sidecar reads from the wiring. */
function hostPathsOf(w: Wiring): string[] {
  return [
    ...w.mounts.map((m) => m.hostPath),
    ...(w.caHostPath ? [w.caHostPath] : []),
    ...(w.sidecar ? [w.sidecar.configHostPath] : []),
    ...(w.mixed ? [w.mixed.resignConfigHostPath] : []),
  ];
}

beforeEach(() => {
  home = mkdtempSync(path.join(realTmpdir, 'wiring-keep-home-'));
  tmp = mkdtempSync(path.join(realTmpdir, 'wiring-keep-tmp-'));
  // TEMP: what os.tmpdir() reads on Windows.
  process.env['TMPDIR'] = tmp;
  process.env['TEMP'] = tmp;
  resetWorkloadAwsWiringForTest();
});

afterEach(() => {
  resetWorkloadAwsWiringForTest();
  setEmbedConfig(undefined);
  if (savedTmpdir === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = savedTmpdir;
  if (savedTemp === undefined) delete process.env['TEMP'];
  else process.env['TEMP'] = savedTemp;
  rmSync(home, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

describe('WorkloadAwsWiring.keepTempFiles (a detached task outlives the process, cdkd#8401)', () => {
  it('the shapes cover both Java trust store writers', async () => {
    const copied: boolean[] = [];
    for (const shape of [
      'emulator (CA bundle, SQS sidecar config, rebuilt Java trust store)',
      'emulator without the SQS sidecar (CA bundle, copied Java trust store)',
    ]) {
      const w = await SHAPES[shape]!();
      setEmbedConfig(undefined);
      const store = w.mounts.find((m) => m.hostPath.endsWith('truststore.p12'))!;
      copied.push(readFileSync(store.hostPath).equals(TRUSTSTORE));
      w.dispose();
    }
    expect(copied).toEqual([false, true]);
  });

  for (const [shape, resolve] of Object.entries(SHAPES)) {
    it(`${shape}: every mounted file survives dispose and the active-wiring swap`, async () => {
      const w = await resolve();
      const paths = hostPathsOf(w);
      expect(paths.length).toBeGreaterThan(0);
      setActiveWorkloadAwsWiring(w);
      const kept = w.keepTempFiles!();
      for (const p of paths) {
        expect(kept.some((d) => path.dirname(p) === d)).toBe(true);
      }
      // What the exit hook runs, then what replacing the wiring runs.
      w.dispose();
      setActiveWorkloadAwsWiring(undefined);
      for (const p of paths) expect(existsSync(p)).toBe(true);
      expect(w.keepTempFiles!()).toEqual([]);
      for (const d of kept) expect(removeKeptWorkloadTempDir(d)).toBe(true);
      for (const p of paths) expect(existsSync(p)).toBe(false);
      for (const d of kept) expect(existsSync(d)).toBe(false);
    });
  }

  it('without keepTempFiles, dispose removes every mounted file (the non-detached path)', async () => {
    for (const resolve of Object.values(SHAPES)) {
      const w = await resolve();
      const paths = hostPathsOf(w);
      w.dispose();
      for (const p of paths) expect(existsSync(p)).toBe(false);
    }
  });

  it("a kept re-signing dir is no longer swept as a dead run's leftover", async () => {
    const w = await SHAPES['mixed mode (CA bundle, re-signing config)']!();
    const resignDir = path.dirname(w.mixed!.resignConfigHostPath);
    w.keepTempFiles!();
    expect(existsSync(path.join(resignDir, 'owner.pid'))).toBe(false);
    // Long after this process is gone; `tmp` holds only this test's dirs.
    sweepStaleResignDirs(Date.now() + STALE_RESIGN_DIR_AGE_MS * 10, tmp);
    expect(existsSync(w.mixed!.resignConfigHostPath)).toBe(true);
  });

  it('the kept marker alone protects a resign dir whose owner.pid could not be removed', async () => {
    const { spawnSync } = await import('node:child_process');
    const w = await SHAPES['mixed mode (CA bundle, re-signing config)']!();
    const resignDir = path.dirname(w.mixed!.resignConfigHostPath);
    w.keepTempFiles!();
    // A pid that existed and is now gone, as if the owner.pid removal had failed.
    writeFileSync(path.join(resignDir, 'owner.pid'), String(spawnSync(process.execPath, ['-e', '0']).pid));
    sweepStaleResignDirs(Date.now() + STALE_RESIGN_DIR_AGE_MS * 10, tmp);
    expect(existsSync(w.mixed!.resignConfigHostPath)).toBe(true);
  });
});

describe('removeKeptWorkloadTempDir', () => {
  const keptCaDir = async (): Promise<string> => {
    const w = await SHAPES['forward with --ca-bundle']!();
    return w.keepTempFiles!()[0]!;
  };

  it('removes a kept dir once and reports it gone afterwards', async () => {
    const dir = await keptCaDir();
    expect(removeKeptWorkloadTempDir(dir)).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(removeKeptWorkloadTempDir(dir)).toBe(false);
  });

  it('accepts a TMPDIR spelled with a doubled or trailing slash', async () => {
    process.env['TEMP'] = process.env['TMPDIR'] = `${tmp.replace(/\/([^/]+)$/, '//$1')}/`;
    const dir = await keptCaDir();
    expect(removeKeptWorkloadTempDir(dir)).toBe(true);
  });

  it('names the TMPDIR to retry with when this process has another one', async () => {
    const dir = await keptCaDir();
    process.env['TEMP'] = process.env['TMPDIR'] = home;
    expect(() => removeKeptWorkloadTempDir(dir)).toThrow(
      `Retry with the TMPDIR the task was started with (${displayUntrustedValue(tmp)})`
    );
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses a live run\'s dir it never handed over, and one holding a file it never wrote', async () => {
    const w = await SHAPES['forward with --ca-bundle']!();
    const live = path.dirname(w.caHostPath!);
    expect(() => removeKeptWorkloadTempDir(live)).toThrow(/never handed over/);
    expect(existsSync(w.caHostPath!)).toBe(true);
    const dir = w.keepTempFiles!()[0]!;
    writeFileSync(path.join(dir, 'unexpected'), 'x');
    expect(() => removeKeptWorkloadTempDir(dir)).toThrow();
    expect(existsSync(path.join(dir, 'unexpected'))).toBe(true);
    // Refused before anything is unlinked: a retry after removing it still works.
    expect(existsSync(path.join(dir, 'ca-bundle.pem'))).toBe(true);
    expect(existsSync(path.join(dir, KEPT_TEMP_DIR_MARKER))).toBe(true);
    rmSync(path.join(dir, 'unexpected'));
    expect(removeKeptWorkloadTempDir(dir)).toBe(true);
  });

  it('refuses a path the wiring never creates, and leaves it in place', () => {
    const outside = mkdtempSync(path.join(home, 'cdk-local-ca-'));
    const foreign = mkdtempSync(path.join(tmp, 'other-tool-ca-'));
    const target = mkdtempSync(path.join(tmp, 'keep-target-'));
    writeFileSync(path.join(target, KEPT_TEMP_DIR_MARKER), '');
    const link = path.join(tmp, 'cdk-local-ca-link');
    symlinkSync(target, link);
    for (const p of [outside, foreign, 'cdk-local-ca-relative', `${tmp}/x/../cdk-local-ca-y`, link]) {
      expect(() => removeKeptWorkloadTempDir(p)).toThrow(/Refusing to remove/);
    }
    for (const p of [outside, foreign, target, link]) expect(existsSync(p)).toBe(true);
  });
});
