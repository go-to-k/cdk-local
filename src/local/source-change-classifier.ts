import path from 'node:path';

export interface ReloadAssetContext {
  oldAssetHash?: string;
  newAssetHash: string;
  newAssetSourceDir: string;
  /**
   * Match by basename: chokidar paths are relative to the cdk.json directory, not the staged asset
   * tree.
   */
  dockerFile: string;
}

export type ReloadVerdict =
  | {
      kind: 'rebuild';
      reason: string;
    }
  | {
      kind: 'soft-reload';
      reason: string;
      newAssetSourceDir: string;
    };

const REBUILD_TRIGGER_BASENAMES: ReadonlySet<string> = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  'requirements.txt',
  'requirements-dev.txt',
  'pyproject.toml',
  'poetry.lock',
  'Pipfile',
  'Pipfile.lock',
  'uv.lock',
  'Gemfile',
  'Gemfile.lock',
  'go.mod',
  'go.sum',
  'Cargo.toml',
  'Cargo.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'Makefile',
  'CMakeLists.txt',
]);

/**
 * `.ts` counts as compiled: images usually pre-build `dist/`, so copying source would leave stale
 * code running.
 */
const COMPILED_LANGUAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.scala',
  '.cs',
  '.swift',
  '.fs',
  '.fsx',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hpp',
  '.zig',
  '.ml',
  '.mli',
  '.elm',
  '.hs',
  '.dart',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
]);

/**
 * A missing or unchanged asset hash must rebuild: a construct edit can change the task spec, which
 * a container restart does not apply.
 */
export function classifySourceChange(
  changedPaths: readonly string[],
  ctx: ReloadAssetContext | undefined
): ReloadVerdict {
  if (!ctx) {
    return { kind: 'rebuild', reason: 'target image is not a CDK docker-image asset' };
  }
  if (!ctx.oldAssetHash || ctx.oldAssetHash === ctx.newAssetHash) {
    return {
      kind: 'rebuild',
      reason:
        'asset hash unchanged across the synth (CDK construct edit or unrelated file) — ' +
        'task-spec changes need a fresh `docker create`, which only the rebuild path runs',
    };
  }
  if (changedPaths.length === 0) {
    return { kind: 'rebuild', reason: 'no changed paths reported (defensive default)' };
  }
  for (const p of changedPaths) {
    const basename = path.basename(p);
    if (basename === ctx.dockerFile) {
      return { kind: 'rebuild', reason: `Dockerfile edit (${basename})` };
    }
    if (basename.startsWith('Dockerfile.')) {
      return { kind: 'rebuild', reason: `Dockerfile.* edit (${basename})` };
    }
    if (REBUILD_TRIGGER_BASENAMES.has(basename)) {
      return { kind: 'rebuild', reason: `dependency manifest edit (${basename})` };
    }
    const ext = path.extname(p).toLowerCase();
    if (COMPILED_LANGUAGE_EXTENSIONS.has(ext)) {
      return {
        kind: 'rebuild',
        reason: `compiled-language source edit (${basename}) — soft-reload would leave the built binary stale`,
      };
    }
  }
  return {
    kind: 'soft-reload',
    reason: `${changedPaths.length} source-only path(s) — skipping rebuild`,
    newAssetSourceDir: ctx.newAssetSourceDir,
  };
}

export function promoteSoftReloadOnPlatformChange(
  verdict: ReloadVerdict,
  freshPlatform: string | undefined,
  livePlatform: string | undefined
): ReloadVerdict {
  if (verdict.kind !== 'soft-reload' || freshPlatform === livePlatform) return verdict;
  return {
    kind: 'rebuild',
    reason: `the platform changed (${livePlatform ?? 'host'} -> ${freshPlatform ?? 'host'}); a soft reload cannot change the container architecture`,
  };
}
