import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { getEmbedConfig } from './embed-config.js';

const KEPT_TEMP_DIR_KINDS = ['ca', 'truststore', 'resign'] as const;

export const KEPT_TEMP_DIR_MARKER = 'kept';

const KEPT_TEMP_DIR_FILES = [
  'ca-bundle.pem',
  'truststore.p12',
  'resign.json',
  'owner.pid',
  KEPT_TEMP_DIR_MARKER,
] as const;

function realPath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/** `dir` comes from an on-disk record: accept only our own marked, non-symlink dirs under tmpdir. */
export function removeKeptWorkloadTempDir(dir: string): boolean {
  const name = path.basename(dir);
  const shown = displayUntrustedValue(dir);
  const product = getEmbedConfig().productName;
  if (
    !path.isAbsolute(dir) ||
    path.resolve(dir) !== dir ||
    !KEPT_TEMP_DIR_KINDS.some((kind) => name.startsWith(`${product}-${kind}-`))
  ) {
    throw new Error(`Refusing to remove ${shown}: not a ${product} workload temp directory.`);
  }
  const parent = realPath(path.dirname(dir));
  if (parent !== undefined && parent !== realPath(tmpdir())) {
    throw new Error(
      `Refusing to remove ${shown}: it is not under this process's temporary directory ` +
        `(${tmpdir()}). Retry with the TMPDIR the task was started with (${displayUntrustedValue(path.dirname(dir))}).`
    );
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
    throw new Error(`Refusing to remove ${shown}: not a directory owned by this user.`);
  }
  if (!existsSync(path.join(dir, KEPT_TEMP_DIR_MARKER))) {
    throw new Error(`Refusing to remove ${shown}: it was never handed over by a detached run.`);
  }
  const foreign = readdirSync(dir).filter(
    (f) => !(KEPT_TEMP_DIR_FILES as readonly string[]).includes(f)
  );
  if (foreign.length > 0) {
    throw new Error(
      `Refusing to remove ${shown}: it holds ${foreign.map((f) => displayUntrustedValue(f)).join(', ')}, which ${product} never wrote. ` +
        'Remove those, then retry.'
    );
  }
  for (const file of KEPT_TEMP_DIR_FILES) rmSync(path.join(dir, file), { force: true });
  rmdirSync(dir);
  return true;
}
