import { lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { getEmbedConfig } from './embed-config.js';

/** The temp-dir kinds `resolveWorkloadAwsWiring` creates (`<tmpdir>/<product>-<kind>-*`). */
const KEPT_TEMP_DIR_KINDS = ['ca', 'truststore', 'resign'] as const;

/**
 * Remove a temp dir that `WorkloadAwsWiring.keepTempFiles` handed over, once
 * nothing mounts it (a detached task's teardown, possibly in a later process).
 * The path comes from a record on disk, so only a dir this product's wiring
 * creates is accepted: directly under `tmpdir()`, named for one of its kinds,
 * a real directory (never a symlink) owned by this user. Returns `false` when
 * it is already gone; throws on any other path, which is never touched.
 */
export function removeKeptWorkloadTempDir(dir: string): boolean {
  const name = path.basename(dir);
  const product = getEmbedConfig().productName;
  if (
    !path.isAbsolute(dir) ||
    path.dirname(dir) !== tmpdir() ||
    !KEPT_TEMP_DIR_KINDS.some((kind) => name.startsWith(`${product}-${kind}-`))
  ) {
    throw new Error(`Refusing to remove ${dir}: not a ${product} workload temp directory.`);
  }
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
    throw new Error(`Refusing to remove ${dir}: not a directory owned by this user.`);
  }
  rmSync(dir, { recursive: true, force: true });
  return true;
}
