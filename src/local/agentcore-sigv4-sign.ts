import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { AGENTCORE_SESSION_ID_HEADER } from './agentcore-client.js';
import { formatAuthority } from '../utils/url-authority.js';

export const AGENTCORE_SIGV4_SERVICE = 'bedrock-agentcore';

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SignAgentCoreInvocationOptions {
  credentials: SigV4Credentials;
  region: string;
  host: string;
  port: number;
  path: string;
  /** Pass a Buffer body through as is: re-encoding a non-UTF-8 body changes the signed bytes. */
  body: string | Buffer;
  sessionId: string;
  method?: string;
  now?: () => number;
}

export interface SignedAgentCoreHeaders {
  authorization: string;
  amzDate: string;
  amzContentSha256: string;
  amzSecurityToken?: string;
}

export async function signAgentCoreInvocation(
  opts: SignAgentCoreInvocationOptions
): Promise<SignedAgentCoreHeaders> {
  const signer = new SignatureV4({
    credentials: {
      accessKeyId: opts.credentials.accessKeyId,
      secretAccessKey: opts.credentials.secretAccessKey,
      ...(opts.credentials.sessionToken && { sessionToken: opts.credentials.sessionToken }),
    },
    region: opts.region,
    service: AGENTCORE_SIGV4_SERVICE,
    sha256: Sha256,
  });

  const request = {
    method: opts.method ?? 'POST',
    protocol: 'http:',
    hostname: opts.host,
    port: opts.port,
    path: opts.path,
    headers: {
      'Content-Type': 'application/json',
      // Signed as is, so it must match the Host that Node sends byte for byte (IPv6 literals
      // bracketed).
      Host: formatAuthority(opts.host, opts.port),
      [AGENTCORE_SESSION_ID_HEADER]: opts.sessionId,
    },
    body: opts.body,
  };

  const signed = await signer.sign(request, {
    ...(opts.now && { signingDate: new Date(opts.now()) }),
  });

  // @smithy/signature-v4 returns mixed-case header keys.
  const get = (name: string): string | undefined => {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(signed.headers)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  const authorization = get('authorization');
  const amzDate = get('x-amz-date');
  const amzContentSha256 = get('x-amz-content-sha256');
  if (!authorization || !amzDate) {
    throw new Error('SigV4 signing produced no Authorization / X-Amz-Date header — internal error');
  }

  const out: SignedAgentCoreHeaders = {
    authorization,
    amzDate,
    amzContentSha256: amzContentSha256 ?? '',
  };
  const amzSecurityToken = get('x-amz-security-token');
  if (amzSecurityToken) out.amzSecurityToken = amzSecurityToken;
  return out;
}
