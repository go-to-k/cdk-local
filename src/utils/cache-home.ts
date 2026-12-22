import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { getEmbedConfig } from '../local/embed-config.js';

/** Never fall back to the OS temp dir: other local users could plant cache entries there. */
export function userCacheHome(
  env: NodeJS.ProcessEnv = process.env,
  home: () => string = homedir
): string | undefined {
  const product = getEmbedConfig()
    .productName.replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^\.*$/, '-');
  const xdg = env['XDG_CACHE_HOME'];
  // XDG requires ignoring relative values; one would resolve inside a possibly untrusted project
  // dir.
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, product);
  let dir: string;
  try {
    dir = home();
  } catch {
    return undefined;
  }
  return isAbsolute(dir) ? join(dir, '.cache', product) : undefined;
}
