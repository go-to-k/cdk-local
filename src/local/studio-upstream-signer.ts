import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { formatAuthority } from '../utils/url-authority.js';
import { defaultCredentialsLoader, type CredentialsLoader } from './sigv4-verify.js';

export interface UpstreamSignRequest {
  method: string;
  host: string;
  port: number;
  path: string;
  body: Buffer;
}

/** Returns the headers to add: `host`, `authorization` and the `x-amz-*` set, all lower-case. */
export type UpstreamSigner = (req: UpstreamSignRequest) => Promise<Record<string, string>>;

/** A child announces this line when it fronts its runtime with an inbound SigV4 gate. */
export const INBOUND_SIGV4_LINE_RE = /^Inbound SigV4 gate: service (\S+), region (\S+)$/;

export function inboundSigV4Line(service: string, region: string | undefined): string {
  return `Inbound SigV4 gate: service ${service}, region ${region ?? '*'}`;
}

/**
 * Signs studio's own forwarded requests with the local credentials, server-side, so the browser
 * never holds them. `region` `*` means the gate pins none.
 */
export function createUpstreamSigner(opts: {
  service: string;
  region: string;
  loadCredentials?: CredentialsLoader;
}): UpstreamSigner {
  const loadCredentials = opts.loadCredentials ?? defaultCredentialsLoader();
  return async (req) => {
    const creds = await loadCredentials();
    const signer = new SignatureV4({
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken && { sessionToken: creds.sessionToken }),
      },
      region: opts.region === '*' ? 'us-east-1' : opts.region,
      service: opts.service,
      sha256: Sha256,
    });
    const host = formatAuthority(req.host, req.port);
    const signed = (await signer.sign({
      method: req.method,
      protocol: 'http:',
      hostname: req.host,
      port: req.port,
      path: req.path.split('?')[0] ?? '/',
      query: parseQuery(req.path),
      headers: { host },
      body: req.body,
    } as never)) as unknown as { headers: Record<string, string> };
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(signed.headers)) {
      out[k.toLowerCase()] = v;
    }
    out['host'] = host;
    return out;
  };
}

function parseQuery(path: string): Record<string, string | string[]> {
  const q = path.indexOf('?');
  if (q === -1) return {};
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(path.slice(q + 1))) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}
