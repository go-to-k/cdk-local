import { STSClient } from '@aws-sdk/client-sts';
import { buildProxyClientConfig } from './aws-proxy.js';
import type { AwsProxyClientConfig } from './aws-proxy.js';
import { displayUntrustedValue, isPasteableCommandArg } from './assembly-path.js';

export async function resolveProfileCredentials(profile: string): Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
}> {
  const sts = new STSClient(buildStsClientConfig({ profile }));
  try {
    const credsProvider = sts.config.credentials;
    const creds = typeof credsProvider === 'function' ? await credsProvider() : credsProvider;
    if (!creds || !creds.accessKeyId || !creds.secretAccessKey) {
      const ssoHint = isPasteableCommandArg(profile)
        ? 'Check `aws sso login --profile ' + profile + '` for SSO profiles'
        : 'For an SSO profile, run `aws sso login` for that profile (the command is not written ' +
          'out because the name as rendered may not be the one your shell would act on)';
      throw new Error(
        `--profile ${displayUntrustedValue(profile)}: credential provider chain resolved without usable credentials. ` +
          `${ssoHint}, or check \`~/.aws/credentials\` / \`~/.aws/config\` for regular profiles.`
      );
    }
    let region: string | undefined;
    try {
      const regionProvider = sts.config.region;
      const resolved =
        typeof regionProvider === 'function' ? await regionProvider() : regionProvider;
      if (typeof resolved === 'string' && resolved.length > 0) region = resolved;
    } catch (err) {
      // Only swallow the missing-region error; auth / IMDS errors must propagate.
      const msg = err instanceof Error ? err.message : String(err);
      const isMissingRegionError =
        /region is missing/i.test(msg) ||
        /could not resolve region/i.test(msg) ||
        /no region in config/i.test(msg) ||
        /region.*not.*set/i.test(msg);
      if (!isMissingRegionError) throw err;
      region = undefined;
    }
    return {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      ...(creds.sessionToken && { sessionToken: creds.sessionToken }),
      ...(region && { region }),
    };
  } finally {
    sts.destroy();
  }
}

export function buildStsClientConfig(args: {
  region?: string | undefined;
  profile?: string | undefined;
}): { region?: string; profile?: string } & AwsProxyClientConfig {
  return {
    ...buildProxyClientConfig({ profile: args.profile }),
    ...(args.region && { region: args.region }),
    ...(args.profile && { profile: args.profile }),
  };
}
