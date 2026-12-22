import { InvalidArgumentError, Option } from 'commander';
import type { Command } from 'commander';
import { getEmbedConfig } from '../local/embed-config.js';
import { describeRejectedRoleArn, isIamRoleArn } from '../utils/role-arn.js';
import { getLogger } from '../utils/logger.js';
import { awsEmulatorEnvName } from '../local/workload-aws-wiring.js';

export function parseContextOptions(contextArgs?: string[]): Record<string, string> {
  const context: Record<string, string> = {};
  if (contextArgs) {
    for (const arg of contextArgs) {
      const eqIndex = arg.indexOf('=');
      if (eqIndex > 0) {
        context[arg.substring(0, eqIndex)] = arg.substring(eqIndex + 1);
      }
    }
  }
  return context;
}

export function commonOptions(): Option[] {
  const { envPrefix } = getEmbedConfig();
  return [
    new Option('--verbose', 'Enable verbose logging').default(false),
    new Option('--profile <profile>', 'AWS profile'),
    new Option(
      '--role-arn <arn>',
      `IAM role ARN to assume for AWS API calls (env: ${envPrefix}_ROLE_ARN)`
    ),
    new Option(
      '-y, --yes',
      'Automatically answer interactive prompts with the recommended response'
    ).default(false),
  ];
}

export function awsEndpointOptions(): Option[] {
  const envName = awsEmulatorEnvName();
  return [
    new Option(
      '--aws-emulator [url]',
      'Run against a local AWS Emulator (default https://127.0.0.1:9297; the port selects ~/.aws/emulator/<port>/): ' +
        "this command's own AWS calls (--from-cfn-stack included) and every workload container use it, and " +
        `containers get only its credentials and trust its CA (env: ${envName})`
    ),
    new Option(
      '--ca-bundle <file>',
      'PEM CA bundle mounted read-only into every workload container, with AWS_CA_BUNDLE / NODE_EXTRA_CA_CERTS / ' +
        'REQUESTS_CA_BUNDLE / SSL_CERT_FILE pointed at it (default: the host AWS_CA_BUNDLE)'
    ),
  ];
}

export function addAwsEndpointOptions(cmd: Command): Command {
  for (const opt of awsEndpointOptions()) cmd.addOption(opt);
  return cmd;
}

/**
 * Keep --region out of commonOptions, so a host CLI (cdkd) can swap that block without losing the
 * flag.
 */
export const regionOption = new Option(
  '--region <region>',
  'AWS region for SDK calls; defaults to AWS_REGION env, the synthesized stack region, or the resolved profile region'
);

/**
 * Backward-compat alias for the previous `deprecatedRegionOption` export.
 * `--region` is no longer deprecated (issue #245) but external callers
 * (including cdkd) may still import the old name. Slated for removal
 * once those callers migrate to {@link regionOption}.
 *
 * @deprecated Use {@link regionOption}.
 */
export const deprecatedRegionOption = regionOption;

export function appOptions(): Option[] {
  const { envPrefix } = getEmbedConfig();
  return [
    new Option(
      '-a, --app <command>',
      `CDK app command (e.g., "node app.ts") or path to a pre-synthesized cloud assembly directory. Falls back to cdk.json or ${envPrefix}_APP env`
    ),
    new Option('--output <path>', 'Output directory for synthesis').default('cdk.out'),
  ];
}

/** Not variadic: `<value...>` would swallow a target that follows the flag. */
export function collectRepeated(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export const contextOptions = [
  new Option(
    '-c, --context <key=value>',
    'Set context values (can be specified multiple times)'
  ).argParser(collectRepeated),
];

/**
 * --assume-role-auto is a separate flag: with `[arn]`, Commander overwrites the accumulated map
 * with `true` when the bare form comes last.
 */
export interface AssumeRoleOption {
  globalArn?: string;
  perLambda: Record<string, string>;
  bareAutoResolve?: boolean;
}

export function parseEmulateRoleVia(raw: string): string {
  const arn = raw.trim();
  if (!isIamRoleArn(arn)) {
    throw new InvalidArgumentError(
      `Invalid --emulate-role-via value ${describeRejectedRoleArn(raw)}: expected an IAM role ARN like arn:aws:iam::123456789012:role/MyRole.`
    );
  }
  return arn;
}

export function emulateRoleViaOption(roleFlag: string): Option {
  return new Option(
    '--emulate-role-via <arn>',
    `When the ${roleFlag} AssumeRole is refused (the role does not trust you), emulate the ` +
      "role's permissions: assume THIS role with the execution role's policies as session " +
      'policies, so only what both allow is allowed. For callers that are not an IAM user ' +
      '(IAM Identity Center, a role session); an IAM user gets the same through ' +
      'sts:GetFederationToken without this flag. An approximation: resource-based policies, ' +
      'key policies and conditions naming the role are not reproduced, and a role with a permissions boundary is not emulated.'
  ).argParser(parseEmulateRoleVia);
}

export function isRoleFlagRequested(value: string | boolean | undefined): boolean {
  return value === true || typeof value === 'string';
}

export function warnIfEmulateRoleViaUnused(
  value: string | undefined,
  args: { roleFlag: string; roleRequested: boolean }
): void {
  if (value === undefined || args.roleRequested) return;
  getLogger().warn(
    `--emulate-role-via has no effect without ${args.roleFlag}: it is used only when that flag's AssumeRole is refused.`
  );
}

export function parseAssumeRoleToken(
  raw: string,
  previous: AssumeRoleOption | undefined
): AssumeRoleOption {
  const acc: AssumeRoleOption = previous ?? { perLambda: {} };
  if (!acc.perLambda) acc.perLambda = {};

  const eqIndex = raw.indexOf('=');
  if (eqIndex === -1) {
    const bare = raw.trim();
    if (!isIamRoleArn(bare)) {
      throw new InvalidArgumentError(
        `Invalid --assume-role value "${raw}": expected an IAM role ARN like arn:aws:iam::123456789012:role/MyRole, or LogicalId=<arn>.`
      );
    }
    acc.globalArn = bare;
    return acc;
  }

  const logicalId = raw.substring(0, eqIndex).trim();
  const arn = raw.substring(eqIndex + 1).trim();
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(logicalId)) {
    throw new InvalidArgumentError(
      `Invalid --assume-role value "${raw}": left-hand side "${logicalId}" must be a CloudFormation logical ID (alphanumeric, leading letter).`
    );
  }
  if (!isIamRoleArn(arn)) {
    throw new InvalidArgumentError(
      `Invalid --assume-role value "${raw}": right-hand side "${arn}" must be an IAM role ARN like arn:aws:iam::123456789012:role/MyRole.`
    );
  }
  acc.perLambda[logicalId] = arn;
  return acc;
}

export function normalizeStartApiAssumeRole(
  raw: AssumeRoleOption | undefined,
  autoResolve: boolean
): AssumeRoleOption | undefined {
  if (raw === undefined) {
    return autoResolve ? { perLambda: {}, bareAutoResolve: true } : undefined;
  }
  if (autoResolve && raw.globalArn) {
    throw new Error(
      `--assume-role-auto auto-resolves EACH routed Lambda's own execution role, ` +
        `but --assume-role ${raw.globalArn} also names a single global default. ` +
        `These are mutually exclusive on the global slot. Either drop the global ARN ` +
        `to keep --assume-role-auto for every Lambda, or drop --assume-role-auto to keep the global default. ` +
        `Per-Lambda overrides (--assume-role <LogicalId>=<arn>) are compatible with either side.`
    );
  }
  if (autoResolve) raw.bareAutoResolve = true;
  return raw;
}

export function effectiveAssumeRoleArn(
  logicalId: string,
  opt: AssumeRoleOption | undefined
): string | undefined {
  if (!opt) return undefined;
  return opt.perLambda?.[logicalId] ?? opt.globalArn;
}
