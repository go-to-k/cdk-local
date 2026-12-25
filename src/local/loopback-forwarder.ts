// Keep the URL as 127.0.0.1: the TLS cert names only loopback, and a host name makes SDKs use
// virtual-hosted S3.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { describeExitWithoutArgv } from '../utils/docker-argv-redaction.js';
import { getDockerCmd } from '../utils/docker-cmd.js';
import { dockerImageOperand } from '../utils/docker-image-operand.js';
import { displayToolOutput } from '../utils/ident-display.js';
import { getLogger } from '../utils/logger.js';
import { pullImage } from './docker-runner.js';
import { getEmbedConfig } from './embed-config.js';
import { RESIGN_SIDECAR_SCRIPT } from './emulator-resign-sidecar.js';

const execFileAsync = promisify(execFile);

export const LOOPBACK_FORWARDER_IMAGE =
  'public.ecr.aws/docker/library/node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a';

const FORWARDER_CA_PATH = '/cdkl-forwarder/ca.pem';

const FORWARDER_RESIGN_CONFIG_PATH = '/cdkl-forwarder/resign.json';

const STATUS_PREFIX = 'CDKL-FWD';

export const LOOPBACK_FORWARDER_SCRIPT = `
const net=require('net'),dns=require('dns'),fs=require('fs'),https=require('https');
const ports=process.argv[1]==='-'?[]:process.argv[1].split(',').map(Number),mode=process.argv[2],ca=process.argv[3]==='-'?undefined:process.argv[3],resign=process.argv[4];
const out=(s)=>process.stdout.write('${STATUS_PREFIX} '+s+'\\n');
function gateway(){try{for(const l of fs.readFileSync('/proc/net/route','utf8').split('\\n').slice(1)){const f=l.trim().split(/\\s+/);if(f[1]==='00000000'&&f[2]&&f[2]!=='00000000'){return [3,2,1,0].map(i=>parseInt(f[2].substr(i*2,2),16)).join('.');}}}catch(e){}return undefined;}
function listen(port,host,up){return new Promise((res)=>{const s=net.createServer((c)=>{const u=net.connect(port,up);c.pipe(u);u.pipe(c);u.on('error',()=>c.destroy());c.on('error',()=>u.destroy());});s.once('error',(e)=>res(e.code||'ERROR'));s.listen(port,host,()=>res(undefined));});}
function tcpProbe(port,up){return new Promise((res)=>{const c=net.connect(port,up);c.setTimeout(5000,()=>{c.destroy();res('ETIMEDOUT');});c.once('connect',()=>{c.destroy();res(undefined);});c.once('error',(e)=>res(e.code||'ERROR'));});}
function healthProbe(port){return new Promise((res)=>{const r=https.get({host:'127.0.0.1',port,path:'/__admin/health',ca:fs.readFileSync(ca),timeout:5000},(m)=>{m.resume();res(m.statusCode===200?undefined:'HTTP_'+m.statusCode);});r.on('timeout',()=>{r.destroy();res('ETIMEDOUT');});r.on('error',(e)=>res(e.code||'ERROR'));});}
dns.lookup('host.docker.internal',{family:4},async(err,addr)=>{
const up=err?gateway():addr;
if(!up&&ports.length>0){out('FAIL '+ports[0]+' NO_UPSTREAM none');return;}
for(const p of ports){const e=await listen(p,'127.0.0.1',up);if(e){out('FAIL '+p+' LISTEN_'+e+' '+up);return;}await listen(p,'::1',up);}
for(const p of ports){const e=await tcpProbe(p,up);if(e){out('FAIL '+p+' '+e+' '+up);return;}}
let probePort=ports[0];
if(resign){const r=await startResigner(resign);if(r.error){out('FAIL '+(r.port||0)+' RESIGN_'+r.error+' '+(up||'none'));return;}probePort=r.port;}
if(mode==='health'&&ca&&probePort){const e=await healthProbe(probePort);if(e){out('FAIL '+probePort+' '+(resign?'RESIGN_UPSTREAM_'+e:e)+' '+(up||'none'));return;}}
out('READY '+(up||'none'));
});
`;

export interface LoopbackForwarderResult {
  name: string;
  ok: boolean;
  failedPort?: number;
  reason?: string;
  upstream?: string;
}

export interface StartLoopbackForwarderOptions {
  workloadContainer: string;
  ports: readonly number[];
  probe: 'tcp' | 'health';
  caHostPath?: string;
  timeoutMs?: number;
  name?: string;
  skipPull?: boolean;
  resignConfigHostPath?: string;
}

export function parseForwarderStatus(
  logs: string
): Omit<LoopbackForwarderResult, 'name'> | undefined {
  for (const raw of logs.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith(`${STATUS_PREFIX} `)) continue;
    const parts = line.slice(STATUS_PREFIX.length + 1).split(' ');
    if (parts[0] === 'READY') {
      return { ok: true, ...(parts[1] && parts[1] !== 'none' ? { upstream: parts[1] } : {}) };
    }
    if (parts[0] === 'FAIL') {
      const port = Number(parts[1]);
      return {
        ok: false,
        ...(Number.isInteger(port) ? { failedPort: port } : {}),
        ...(parts[2] ? { reason: parts[2] } : {}),
        ...(parts[3] && parts[3] !== 'none' ? { upstream: parts[3] } : {}),
      };
    }
  }
  return undefined;
}

export function buildLoopbackForwarderDockerArgs(
  opts: Pick<
    StartLoopbackForwarderOptions,
    'workloadContainer' | 'ports' | 'probe' | 'caHostPath' | 'skipPull' | 'resignConfigHostPath'
  > & {
    name: string;
  }
): string[] {
  const ns = `container:${opts.workloadContainer}`;
  const args = ['run', '-d', '--rm', '--name', opts.name, '--network', ns, '--pid', ns];
  if (opts.skipPull) args.push('--pull', 'never');
  args.push(
    ...forwarderMounts(opts),
    '--entrypoint',
    'node',
    dockerImageOperand(LOOPBACK_FORWARDER_IMAGE),
    ...forwarderCommand(opts)
  );
  return args;
}

/**
 * Docker refuses these on a `--network container:<id>` container, so the namespace owner carries
 * them.
 */
export interface LoopbackForwarderNamespace {
  network: string;
  networkAliases?: readonly string[];
  publish?: readonly string[];
  addHosts?: readonly string[];
  links?: readonly string[];
}

export interface NamespaceOwnerForwarderOptions {
  name: string;
  namespace: LoopbackForwarderNamespace;
  ports: readonly number[];
  probe: 'tcp' | 'health';
  caHostPath?: string;
  skipPull?: boolean;
  resignConfigHostPath?: string;
}

/** Start before the workload; remove after it with `docker rm -f` (node ignores SIGTERM as PID 1). */
export function buildNamespaceOwnerForwarderDockerArgs(
  opts: NamespaceOwnerForwarderOptions
): string[] {
  const ns = opts.namespace;
  const args = ['run', '-d', '--rm', '--name', opts.name, '--network', ns.network];
  for (const a of ns.networkAliases ?? []) args.push('--network-alias', a);
  for (const p of ns.publish ?? []) args.push('-p', p);
  for (const h of ns.addHosts ?? []) args.push('--add-host', h);
  for (const l of ns.links ?? []) args.push('--link', l);
  if (opts.skipPull) args.push('--pull', 'never');
  args.push(
    ...forwarderMounts(opts),
    '--entrypoint',
    'node',
    dockerImageOperand(LOOPBACK_FORWARDER_IMAGE),
    ...forwarderCommand(opts)
  );
  return args;
}

function forwarderMounts(
  opts: Pick<NamespaceOwnerForwarderOptions, 'caHostPath' | 'resignConfigHostPath'>
): string[] {
  const args: string[] = [];
  if (opts.caHostPath) args.push('-v', `${opts.caHostPath}:${FORWARDER_CA_PATH}:ro`);
  if (opts.resignConfigHostPath) {
    args.push('-v', `${opts.resignConfigHostPath}:${FORWARDER_RESIGN_CONFIG_PATH}:ro`);
  }
  return args;
}

function forwarderCommand(
  opts: Pick<
    NamespaceOwnerForwarderOptions,
    'ports' | 'probe' | 'caHostPath' | 'resignConfigHostPath'
  >
): string[] {
  const resign = opts.resignConfigHostPath !== undefined;
  return [
    '-e',
    resign ? RESIGN_SIDECAR_SCRIPT + LOOPBACK_FORWARDER_SCRIPT : LOOPBACK_FORWARDER_SCRIPT,
    opts.ports.length > 0 ? opts.ports.join(',') : '-',
    opts.probe === 'health' && opts.caHostPath ? 'health' : 'tcp',
    // The resign config is positional after the CA path: `-` holds the CA slot.
    ...(opts.caHostPath ? [FORWARDER_CA_PATH] : resign ? ['-'] : []),
    ...(resign ? [FORWARDER_RESIGN_CONFIG_PATH] : []),
  ];
}

let imageReady: Promise<void> | undefined;
let pullFailure: { at: number; error: unknown } | undefined;
const PULL_FAILURE_TTL_MS = 60_000;

export async function ensureForwarderImage(skipPull = false): Promise<void> {
  if (skipPull) return;
  if (pullFailure && Date.now() - pullFailure.at < PULL_FAILURE_TTL_MS) throw pullFailure.error;
  imageReady ??= (async () => {
    try {
      await execFileAsync(getDockerCmd(), [
        'image',
        'inspect',
        dockerImageOperand(LOOPBACK_FORWARDER_IMAGE),
      ]);
    } catch {
      await pullImage(LOOPBACK_FORWARDER_IMAGE, false);
    }
  })().catch((err: unknown) => {
    imageReady = undefined;
    pullFailure = { at: Date.now(), error: err };
    throw err;
  });
  return imageReady;
}

export function resetLoopbackForwarderForTest(): void {
  imageReady = undefined;
  pullFailure = undefined;
}

export function newLoopbackForwarderName(): string {
  return `${getEmbedConfig().resourceNamePrefix}-awsfwd-${process.pid}-${randomBytes(4).toString('hex')}`;
}

export async function startLoopbackForwarder(
  opts: StartLoopbackForwarderOptions
): Promise<LoopbackForwarderResult> {
  const logger = getLogger().child('forwarder');
  await ensureForwarderImage(opts.skipPull === true);
  const name = opts.name ?? newLoopbackForwarderName();
  const args = buildLoopbackForwarderDockerArgs({ ...opts, name });
  logger.debug(`Starting loopback forwarder ${name} for ports ${opts.ports.join(',')}`);
  try {
    await execFileAsync(getDockerCmd(), args);
  } catch (error) {
    const err = error as { stderr?: string };
    throw new Error(
      `Could not start the loopback forwarder container: ${displayToolOutput(err.stderr?.trim() || describeExitWithoutArgv(error))}`
    );
  }
  return awaitLoopbackForwarderStatus(name, opts.timeoutMs);
}

export async function awaitLoopbackForwarderStatus(
  name: string,
  timeoutMs = 20_000
): Promise<LoopbackForwarderResult> {
  const logger = getLogger().child('forwarder');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let logs = '';
    try {
      const r = await execFileAsync(getDockerCmd(), ['logs', name]);
      logs = `${r.stdout}\n${r.stderr}`;
    } catch (error) {
      const err = error as { stderr?: string };
      throw new Error(
        `The loopback forwarder container exited before reporting: ${displayToolOutput(err.stderr?.trim() || describeExitWithoutArgv(error))}`
      );
    }
    const status = parseForwarderStatus(logs);
    if (status) {
      logger.debug(
        status.ok
          ? `Loopback forwarder ${name} ready (upstream ${status.upstream ?? '?'})`
          : `Loopback forwarder ${name} failed: port ${status.failedPort} ${status.reason}`
      );
      return { name, ...status };
    }
    if (Date.now() > deadline) {
      await execFileAsync(getDockerCmd(), ['rm', '-f', name]).catch(() => undefined);
      throw new Error('The loopback forwarder container did not report readiness in time.');
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export function describeForwarderFailure(
  result: LoopbackForwarderResult,
  endpointLabel: string
): string {
  const port = result.failedPort ?? 0;
  const via = result.upstream ? ` via ${result.upstream}:${port}` : '';
  const reason = result.reason ?? 'unknown';
  if (reason.startsWith('RESIGN_UPSTREAM_')) {
    return (
      `${endpointLabel}: the AWS Emulator sidecar started, but a health check through it did not ` +
      `reach the emulator (${reason.slice('RESIGN_UPSTREAM_'.length)}). Check that the emulator is still ` +
      'running, and that its certificate comes from the CA cdk-local trusts (a restart issues a new one).'
    );
  }
  if (reason.startsWith('RESIGN_')) {
    const inUse = reason === 'RESIGN_EADDRINUSE';
    const where = port > 0 ? ` on 127.0.0.1:${port}` : '';
    return (
      `${endpointLabel}: the AWS Emulator sidecar could not start${where} ` +
      `inside the workload container (${reason.slice('RESIGN_'.length)}). ` +
      (inUse
        ? `The workload already listens on port ${port}; under --aws-emulator it is reserved for the AWS Emulator sidecar.`
        : reason.startsWith('RESIGN_CONFIG_')
          ? 'Its config file was not readable in the container; check that the temp directory is shared with Docker.'
          : 'It could not listen on that address inside the container.')
    );
  }
  if (reason.startsWith('LISTEN_')) {
    return (
      `${endpointLabel}: the workload container already uses port ${port} on its loopback, so ` +
      `cdk-local cannot forward 127.0.0.1:${port} to the host. Run the endpoint on another port.`
    );
  }
  if (
    reason.startsWith('HTTP_') ||
    reason.includes('CERT') ||
    reason === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    return (
      `${endpointLabel}: containers reach port ${port}${via}, but its health check failed (${reason}). ` +
      `Check that the endpoint on port ${port} is the one whose CA cdk-local mounted (a restart issues a new certificate).`
    );
  }
  // Docker Desktop's host.docker.internal is in 192.168.65.0/24; on Linux the forwarder dials the
  // bridge gateway.
  const gw =
    result.upstream &&
    /^\d+\.\d+\.\d+\.\d+$/.test(result.upstream) &&
    !result.upstream.startsWith('192.168.65.')
      ? result.upstream
      : '<docker bridge gateway, e.g. 172.17.0.1>';
  return (
    `${endpointLabel}: containers cannot reach port ${port} on the host${via} (${reason}). ` +
    `cdk-local forwards 127.0.0.1:${port} inside each workload container to the host, so the endpoint ` +
    `must also accept connections from the Docker network. On Docker Desktop, publish it on the ` +
    `host's 127.0.0.1 (\`-p 127.0.0.1:${port}:${port}\`). On Linux, publish it on 127.0.0.1 AND on the ` +
    `Docker bridge gateway: run the emulator's Docker image with ` +
    `\`-p 127.0.0.1:${port}:${port} -p ${gw}:${port}:${port}\` (a native install listens on one address ` +
    `only, so it cannot serve this machine and containers at once). Do not bind 0.0.0.0 on a host: ` +
    `that opens it to your network.`
  );
}
