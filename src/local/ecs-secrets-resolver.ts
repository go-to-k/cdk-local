import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { isAwsServiceRoutedToEmulator } from '../utils/aws-proxy.js';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent } from '../utils/ident-display.js';
import { firstUsableRegion } from './dynamic-reference-resolver.js';

export class EcsSecretsResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsSecretsResolutionError';
    Object.setPrototypeOf(this, EcsSecretsResolutionError.prototype);
  }
}

export interface SecretEntry {
  containerName: string;
  name: string;
  valueFrom: string;
}

export interface ResolvedSecret extends SecretEntry {
  value: string;
}

export interface ResolveEcsSecretsOptions {
  region?: string;
  profile?: string;
  secretsManagerClient?: SecretsManagerClient;
  ssmClient?: SSMClient;
}

export async function resolveEcsSecrets(
  entries: SecretEntry[],
  options: ResolveEcsSecretsOptions = {}
): Promise<ResolvedSecret[]> {
  if (entries.length === 0) return [];
  const logger = getLogger().child('ecs-secrets');

  // A secret is readable only in its own region, so the ARN's region wins over `options.region`.
  const owned: Array<{ destroy(): void }> = [];
  const smClients = new Map<string, SecretsManagerClient>();
  const ssmClients = new Map<string, SSMClient>();
  const clientsFor = (
    containerName: string,
    valueFrom: string
  ): { secretsClient: SecretsManagerClient; ssmClient: SSMClient } => {
    const workload = { containerName };
    const region = secretRegion(valueFrom, options.region);
    const smKey = `${isAwsServiceRoutedToEmulator('SECRETS_MANAGER', workload)}|${region ?? ''}`;
    const ssmKey = `${isAwsServiceRoutedToEmulator('SSM', workload)}|${region ?? ''}`;
    let secretsClient = options.secretsManagerClient ?? smClients.get(smKey);
    if (!secretsClient) {
      secretsClient = new SecretsManagerClient({
        ...workloadClientConfig({ profile: options.profile, service: 'SECRETS_MANAGER', workload }),
        ...(region && { region }),
        ...(options.profile && { profile: options.profile }),
      });
      smClients.set(smKey, secretsClient);
      owned.push(secretsClient);
    }
    let ssmClient = options.ssmClient ?? ssmClients.get(ssmKey);
    if (!ssmClient) {
      ssmClient = new SSMClient({
        ...workloadClientConfig({ profile: options.profile, service: 'SSM', workload }),
        ...(region && { region }),
        ...(options.profile && { profile: options.profile }),
      });
      ssmClients.set(ssmKey, ssmClient);
      owned.push(ssmClient);
    }
    return { secretsClient, ssmClient };
  };

  try {
    const results = await Promise.all(
      entries.map(async (entry) => {
        const { secretsClient, ssmClient } = clientsFor(entry.containerName, entry.valueFrom);
        const value = await resolveOne(entry, secretsClient, ssmClient);
        logger.debug(
          `Resolved secret ${displayIdent(entry.containerName)}.${displayIdent(entry.name)} (${displayUntrustedValue(entry.valueFrom)})`
        );
        return { ...entry, value };
      })
    );
    return results;
  } finally {
    for (const c of owned) c.destroy();
  }
}

export function secretRegion(valueFrom: string, fallback: string | undefined): string | undefined {
  const parts = valueFrom.startsWith('arn:') ? valueFrom.split(':') : [];
  return firstUsableRegion(parts.length >= 6 ? parts[3] : undefined, fallback);
}

async function resolveOne(
  entry: SecretEntry,
  secretsClient: SecretsManagerClient,
  ssmClient: SSMClient
): Promise<string> {
  const arn = entry.valueFrom;
  const shape = classifySecretArn(arn);
  switch (shape.kind) {
    case 'secrets-manager':
      return resolveSecretsManager(entry, shape, secretsClient);
    case 'ssm':
      return resolveSsm(entry, shape, ssmClient);
    case 'unknown':
      throw new EcsSecretsResolutionError(
        `Container ${displayUntrustedValue(entry.containerName)} secret ${displayUntrustedValue(entry.name)} references an unsupported ValueFrom shape ${displayUntrustedValue(arn)}. ` +
          'Expected Secrets Manager ARN (optionally with :<json-key>::) or SSM Parameter ARN.'
      );
  }
}

interface SecretsManagerShape {
  kind: 'secrets-manager';
  baseArn: string;
  jsonKey?: string;
}

interface SsmShape {
  kind: 'ssm';
  name: string;
}

interface UnknownShape {
  kind: 'unknown';
}

export function classifySecretArn(arn: string): SecretsManagerShape | SsmShape | UnknownShape {
  if (!arn.startsWith('arn:')) return { kind: 'unknown' };

  const smMatch = /^(arn:[^:]+:secretsmanager:[^:]+:\d+:secret:[^:]+)(?::([^:]+)::?)?$/.exec(arn);
  if (smMatch) {
    const out: SecretsManagerShape = { kind: 'secrets-manager', baseArn: smMatch[1]! };
    if (smMatch[2]) out.jsonKey = smMatch[2];
    return out;
  }

  const ssmMatch = /^arn:[^:]+:ssm:[^:]+:\d+:parameter(\/.+)$/.exec(arn);
  if (ssmMatch) {
    return { kind: 'ssm', name: ssmMatch[1]! };
  }

  return { kind: 'unknown' };
}

async function resolveSecretsManager(
  entry: SecretEntry,
  shape: SecretsManagerShape,
  client: SecretsManagerClient
): Promise<string> {
  let secretString: string | undefined;
  try {
    const resp = await client.send(new GetSecretValueCommand({ SecretId: shape.baseArn }));
    secretString = resp.SecretString;
  } catch (err) {
    throw new EcsSecretsResolutionError(
      `Failed to resolve Secrets Manager secret for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)} (${displayUntrustedValue(shape.baseArn)}): ${describeAwsFailureForWarn(
        err,
        'SecretsManager GetSecretValue'
      )}`
    );
  }
  if (secretString === undefined) {
    throw new EcsSecretsResolutionError(
      `Secrets Manager returned no SecretString for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)} (${displayUntrustedValue(shape.baseArn)}). ` +
        'Binary secrets are not supported.'
    );
  }
  if (shape.jsonKey === undefined) return secretString;

  let parsed: unknown;
  try {
    parsed = JSON.parse(secretString);
  } catch (err) {
    // Never include the parser's message or input length: V8 quotes the input, which is the secret
    // plaintext.
    const kind = err instanceof Error ? err.name : 'unknown';
    throw new EcsSecretsResolutionError(
      `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} specified json-key ${displayIdent(shape.jsonKey)} but the secret value is not valid JSON (${kind}). ` +
        'The parser detail is withheld because it would echo the secret plaintext.'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EcsSecretsResolutionError(
      `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} specified json-key ${displayIdent(shape.jsonKey)} but the secret root is not a JSON object.`
    );
  }
  const value = (parsed as Record<string, unknown>)[shape.jsonKey];
  if (value === undefined) {
    throw new EcsSecretsResolutionError(
      `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} specified json-key ${displayIdent(shape.jsonKey)} but no such key exists in the secret JSON.`
    );
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

async function resolveSsm(entry: SecretEntry, shape: SsmShape, client: SSMClient): Promise<string> {
  try {
    const resp = await client.send(
      new GetParameterCommand({ Name: shape.name, WithDecryption: true })
    );
    const value = resp.Parameter?.Value;
    if (value === undefined) {
      throw new EcsSecretsResolutionError(
        `SSM parameter ${displayUntrustedValue(shape.name)} returned no Value for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)}.`
      );
    }
    return value;
  } catch (err) {
    if (err instanceof EcsSecretsResolutionError) throw err;
    throw new EcsSecretsResolutionError(
      `Failed to resolve SSM parameter for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)} (${displayUntrustedValue(shape.name)}): ${describeAwsFailureForWarn(
        err,
        'SSM GetParameter (ECS secret)'
      )}`
    );
  }
}
