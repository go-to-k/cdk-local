import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getDockerCmd } from '../utils/docker-cmd.js';

const execFileAsync = promisify(execFile);

export async function getContainerNetworkIp(
  containerId: string,
  networkName: string
): Promise<string | undefined> {
  const format = `{{with index .NetworkSettings.Networks "${networkName}"}}{{.IPAddress}}{{end}}`;
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'inspect',
      '--format',
      format,
      containerId,
    ]);
    const ip = stdout.trim();
    if (!ip) return undefined;
    return ip;
  } catch {
    return undefined;
  }
}

/** `with index` yields empty output, not a template error, for an unpublished port. */
export async function getPublishedHostPort(
  containerId: string,
  containerPort: number,
  protocol: 'tcp' | 'udp' = 'tcp'
): Promise<number | undefined> {
  const key = `${containerPort}/${protocol}`;
  const format = `{{with index .NetworkSettings.Ports "${key}"}}{{with index . 0}}{{.HostPort}}{{end}}{{end}}`;
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'inspect',
      '--format',
      format,
      containerId,
    ]);
    const raw = stdout.trim();
    if (!raw) return undefined;
    const port = parseInt(raw, 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}
