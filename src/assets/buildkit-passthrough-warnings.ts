import type { DockerImageAssetSource } from '../types/assets.js';
import { getEmbedConfig } from '../local/embed-config.js';
import {
  assemblyPathEscape,
  displayUntrustedValue,
  renderAssemblyPathEscape,
} from '../utils/assembly-path.js';
import { getLogger } from '../utils/logger.js';
import { cacheOptionToFlag } from './docker-cache-option.js';

/** Warn, never refuse or fail the build: the CDK CLI forwards these host paths as written. */

type PassthroughField =
  | 'dockerFile'
  | 'dockerBuildContexts'
  | 'dockerBuildSecrets'
  | 'dockerBuildSsh'
  | 'cacheFrom'
  | 'cacheTo'
  | 'dockerOutputs';

interface HostPathRef {
  field: PassthroughField;
  where: string;
  path: string;
  write: boolean;
}

function candidateHostPaths(
  value: string,
  opts: { bareIsWrite: boolean }
): { path: string; write: boolean }[] {
  const out: { path: string; write: boolean }[] = [];
  for (const part of value.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) {
      const bare = part.trim();
      if (bare.length > 0) out.push({ path: bare, write: opts.bareIsWrite });
      continue;
    }
    const key = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim();
    if (v.length === 0) continue;
    if (key !== 'src' && key !== 'source' && key !== 'dest') continue;
    out.push({ path: v, write: key === 'dest' });
  }
  return out;
}

/**
 * Judge the rendered argv strings, not the struct: nothing is quoted, so CSV smuggled into keys or
 * params reaches BuildKit.
 */
function hostPathsOf(source: DockerImageAssetSource): HostPathRef[] {
  const refs: HostPathRef[] = [];

  if (source.dockerFile) {
    refs.push({ field: 'dockerFile', where: 'dockerFile', path: source.dockerFile, write: false });
  }
  for (const [k, v] of Object.entries(source.dockerBuildContexts ?? {})) {
    const rendered = `${k}=${v}`;
    const contextPath = rendered
      .slice(rendered.indexOf('=') + 1)
      .trim()
      .replace(/^oci-layout:\/\//, '');
    if (contextPath.length === 0) continue;
    refs.push({ field: 'dockerBuildContexts', where: k, path: contextPath, write: false });
  }
  const ssh = source.dockerBuildSsh ?? '';
  const sshEq = ssh.indexOf('=');
  (sshEq < 0 ? [] : ssh.slice(sshEq + 1).split(',')).forEach((entry, i) => {
    const p = entry.trim();
    if (p.length > 0) {
      refs.push({ field: 'dockerBuildSsh', where: String(i), path: p, write: false });
    }
  });
  for (const [k, v] of Object.entries(source.dockerBuildSecrets ?? {})) {
    for (const { path: p, write } of candidateHostPaths(`id=${k},${v}`, {
      bareIsWrite: false,
    })) {
      refs.push({ field: 'dockerBuildSecrets', where: k, path: p, write });
    }
  }
  (source.cacheFrom ?? []).forEach((c, i) => {
    for (const { path: p, write } of candidateHostPaths(cacheOptionToFlag(c), {
      bareIsWrite: false,
    })) {
      refs.push({ field: 'cacheFrom', where: String(i), path: p, write });
    }
  });
  if (source.cacheTo) {
    for (const { path: p, write } of candidateHostPaths(cacheOptionToFlag(source.cacheTo), {
      bareIsWrite: false,
    })) {
      refs.push({ field: 'cacheTo', where: 'cacheTo', path: p, write });
    }
  }
  (source.dockerOutputs ?? []).forEach((o, i) => {
    for (const { path: p, write } of candidateHostPaths(o, { bareIsWrite: true })) {
      refs.push({ field: 'dockerOutputs', where: String(i), path: p, write });
    }
  });

  return refs;
}

const warnedPassthroughs = new Set<string>();

export function resetBuildKitPassthroughWarnings(): void {
  warnedPassthroughs.clear();
}

export function warnEscapingBuildKitPaths(
  source: DockerImageAssetSource,
  base: string,
  bound: string
): void {
  const logger = getLogger().child('assets');
  for (const ref of hostPathsOf(source)) {
    const escape = assemblyPathEscape(base, bound, ref.path);
    if (escape === undefined) continue;
    const verb = ref.write ? 'WRITE to' : 'read';
    const line =
      `Docker asset ${ref.field}` +
      (ref.where === ref.field ? '' : `[${displayUntrustedValue(ref.where)}]`) +
      ` names a host path outside the assembly, which ` +
      renderAssemblyPathEscape(
        escape,
        bound,
        'load',
        `${getEmbedConfig().productName} will ${verb} it during the image build, matching ` +
          `the CDK CLI — a pre-synthesized assembly is trusted input. If you did not ` +
          `produce this assembly, that is a host path it chose and the CloudFormation ` +
          `template does not show.`
      );
    if (warnedPassthroughs.has(line)) {
      logger.debug(line);
      continue;
    }
    warnedPassthroughs.add(line);
    logger.warn(line);
  }
}
