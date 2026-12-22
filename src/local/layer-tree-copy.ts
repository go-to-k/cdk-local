import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Not recursive `cpSync`: it can rewrite, follow or write through symlinks. Keep link targets
 * verbatim and never write through a link.
 */
export function copyLayerTreeLastWins(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  copyDirLastWins(realpathSync(src), dest);
}

function copyDirLastWins(fromDir: string, toDir: string): void {
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const from = join(fromDir, entry.name);
    const to = join(toDir, entry.name);
    if (entry.isSymbolicLink()) {
      removeUnless(to, 'symlink');
      symlinkSync(readlinkSync(from), to);
    } else if (entry.isDirectory()) {
      removeUnless(to, 'directory');
      mkdirSync(to, { recursive: true });
      copyDirLastWins(from, to);
    } else {
      removeUnless(to, 'file');
      cpSync(from, to, { force: true });
    }
  }
}

function removeUnless(to: string, kind: 'symlink' | 'directory' | 'file'): void {
  let st;
  try {
    st = lstatSync(to);
  } catch {
    return;
  }
  if (kind === 'directory' && st.isDirectory()) return;
  if (kind === 'file' && st.isFile()) return;
  rmSync(to, { recursive: true, force: true });
}
