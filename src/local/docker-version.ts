import { runDockerStreaming } from '../utils/docker-cmd.js';

/** `--add-host ...:host-gateway` needs Docker 20.10+. */
export const HOST_GATEWAY_MIN_VERSION: ParsedDockerVersion = { major: 20, minor: 10, patch: 0 };

export interface ParsedDockerVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseDockerVersion(raw: string): ParsedDockerVersion | null {
  const trimmed = raw.trim();
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
  };
}

export function compareDockerVersions(a: ParsedDockerVersion, b: ParsedDockerVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export interface HostGatewayProbeResult {
  rawVersion: string;
  parsed: ParsedDockerVersion | null;
  supported: boolean;
}

export async function probeHostGatewaySupport(): Promise<HostGatewayProbeResult> {
  const result = await runDockerStreaming(['version', '--format', '{{.Server.Version}}'], {
    streamLive: false,
  });
  const rawVersion = result.stdout.trim();
  const parsed = parseDockerVersion(rawVersion);
  // Empty output means a broken probe, not an unknown engine, so report unsupported.
  if (rawVersion === '') {
    return { rawVersion, parsed: null, supported: false };
  }
  // Unparseable non-empty versions (podman, finch, nerdctl) count as supported.
  const supported = parsed === null || compareDockerVersions(parsed, HOST_GATEWAY_MIN_VERSION) >= 0;
  return { rawVersion, parsed, supported };
}

export const HOST_DOCKER_INTERNAL_GATEWAY: { host: string; ip: string } = {
  host: 'host.docker.internal',
  ip: 'host-gateway',
};

let hostGatewayExtraHostsCache: Promise<{ host: string; ip: string }[]> | undefined;

export async function resolveHostGatewayExtraHosts(): Promise<{ host: string; ip: string }[]> {
  if (hostGatewayExtraHostsCache === undefined) {
    hostGatewayExtraHostsCache = probeHostGatewaySupport()
      .then((probe) => (probe.supported ? [{ ...HOST_DOCKER_INTERNAL_GATEWAY }] : []))
      .catch(() => []);
  }
  return hostGatewayExtraHostsCache;
}

export function resetHostGatewayExtraHostsCache(): void {
  hostGatewayExtraHostsCache = undefined;
}
