import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const { removeKeptWorkloadTempDir } = await import('../../../src/local/workload-temp-dirs.js');
const { findRealAwsExceptions } = await import('../../../src/local/aws-emulator-mixed-mode.js');
const { createMixedModeTlsMaterials } = await import('../../../src/local/mixed-mode-tls.js');

type Wiring = Awaited<ReturnType<typeof resolveWorkloadAwsWiring>>;

const EMU_CA = createMixedModeTlsMaterials().caCertPem;
const TRUSTSTORE = Buffer.from([0x30, 0x82, 0x01, 0x00, 0xde, 0xad, 0xbe, 0xef]);
const healthy = async (): Promise<undefined> => undefined;
const noQueueUrls = async (): Promise<undefined> => undefined;

let home: string;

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

/** Every wiring shape that writes temp files. */
const SHAPES: Record<string, () => Promise<Wiring>> = {
  'forward with --ca-bundle': async () => {
    const ca = path.join(home, 'ca.pem');
    writeFileSync(ca, EMU_CA);
    return resolveWorkloadAwsWiring({ caBundle: ca, env: {}, homeDir: home });
  },
  'emulator (CA bundle, SQS sidecar config, Java trust store)': async () => {
    writeEmulatorRun(9371);
    return resolveWorkloadAwsWiring({
      awsEmulator: 'https://127.0.0.1:9371',
      env: {},
      homeDir: home,
      probeHealth: healthy,
      probeQueueUrls: noQueueUrls,
    });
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
  home = mkdtempSync(path.join(tmpdir(), 'wiring-keep-'));
  resetWorkloadAwsWiringForTest();
});

afterEach(() => {
  resetWorkloadAwsWiringForTest();
  rmSync(home, { recursive: true, force: true });
});

describe('WorkloadAwsWiring.keepTempFiles (a detached task outlives the process, cdkd#8401)', () => {
  for (const [shape, resolve] of Object.entries(SHAPES)) {
    it(`${shape}: every mounted file survives dispose and the active-wiring swap`, async () => {
      const w = await resolve();
      const paths = hostPathsOf(w);
      expect(paths.length).toBeGreaterThan(0);
      setActiveWorkloadAwsWiring(w);
      const kept = w.keepTempFiles!();
      try {
        for (const p of paths) {
          expect(kept.some((d) => path.dirname(p) === d)).toBe(true);
        }
        // What the exit hook runs, then what replacing the wiring runs.
        w.dispose();
        setActiveWorkloadAwsWiring(undefined);
        for (const p of paths) expect(existsSync(p)).toBe(true);
        expect(w.keepTempFiles!()).toEqual([]);
      } finally {
        for (const d of kept) removeKeptWorkloadTempDir(d);
      }
      for (const p of paths) expect(existsSync(p)).toBe(false);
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
    const kept = w.keepTempFiles!();
    try {
      expect(existsSync(path.join(resignDir, 'owner.pid'))).toBe(false);
      // Long after this process is gone.
      sweepStaleResignDirs(Date.now() + STALE_RESIGN_DIR_AGE_MS * 10);
      expect(existsSync(w.mixed!.resignConfigHostPath)).toBe(true);
    } finally {
      for (const d of kept) removeKeptWorkloadTempDir(d);
    }
  });
});

describe('removeKeptWorkloadTempDir', () => {
  it('removes a kept dir once and reports it gone afterwards', async () => {
    const w = await SHAPES['forward with --ca-bundle']!();
    const [dir] = w.keepTempFiles!();
    expect(removeKeptWorkloadTempDir(dir!)).toBe(true);
    expect(existsSync(dir!)).toBe(false);
    expect(removeKeptWorkloadTempDir(dir!)).toBe(false);
  });

  it('refuses a path the wiring never creates, and leaves it in place', () => {
    const outside = mkdtempSync(path.join(home, 'cdk-local-ca-'));
    const foreign = mkdtempSync(path.join(tmpdir(), 'other-tool-ca-'));
    const target = mkdtempSync(path.join(tmpdir(), 'keep-target-'));
    const link = path.join(tmpdir(), `cdk-local-ca-link-${process.pid}`);
    symlinkSync(target, link);
    try {
      for (const p of [outside, foreign, 'cdk-local-ca-relative', link]) {
        expect(() => removeKeptWorkloadTempDir(p)).toThrow(/Refusing to remove/);
      }
      for (const p of [outside, foreign, target, link]) expect(existsSync(p)).toBe(true);
    } finally {
      rmSync(link, { force: true });
      for (const d of [foreign, target]) rmSync(d, { recursive: true, force: true });
    }
  });
});
