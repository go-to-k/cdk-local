import type { StudioTargetKind } from './studio-events.js';
import { defineOwnKey } from '../utils/own-keys.js';

export interface BooleanOptionSpec {
  flag: string;
  kind: 'boolean';
  label: string;
  help?: string;
}

export interface ScalarOptionSpec {
  flag: string;
  kind: 'scalar';
  label: string;
  placeholder?: string;
  inputType?: 'text' | 'number';
  /** The gate boolean MUST appear earlier in the same kind's array. */
  showWhen?: string;
  help?: string;
}

export interface RepeatPairOptionSpec {
  flag: string;
  kind: 'repeat-pair';
  label: string;
  sep: string;
  leftPlaceholder: string;
  rightPlaceholder: string;
  help?: string;
}

export interface EnvKvOptionSpec {
  flag: string;
  kind: 'env-kv';
  label: string;
  sep: string;
  leftPlaceholder: string;
  rightPlaceholder: string;
  help?: string;
}

export type OptionSpec =
  | BooleanOptionSpec
  | ScalarOptionSpec
  | RepeatPairOptionSpec
  | EnvKvOptionSpec;

export interface PairValue {
  left: string;
  right: string;
}

export type OptionValues = Record<string, boolean | string | PairValue[]>;

export const OPTION_SPECS: Partial<Record<StudioTargetKind, OptionSpec[]>> = {
  lambda: [
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
  alb: [
    { flag: '--tls', kind: 'boolean', label: 'TLS (terminate HTTPS locally)' },
    {
      flag: '--tls-cert',
      kind: 'scalar',
      label: 'TLS cert',
      placeholder: './cert.pem',
      showWhen: '--tls',
    },
    {
      flag: '--tls-key',
      kind: 'scalar',
      label: 'TLS key',
      placeholder: './key.pem',
      showWhen: '--tls',
    },
    {
      flag: '--lb-port',
      kind: 'repeat-pair',
      label: 'Listener port remap',
      sep: '=',
      leftPlaceholder: 'listenerPort',
      rightPlaceholder: 'hostPort',
    },
    {
      flag: '--assume-host',
      kind: 'scalar',
      label: 'Assume host',
      placeholder: 'api.example.com',
      help: 'Route and forward every request as if it carried this Host (host-header rules see it; the target receives it). <listenerPort>=<host> limits it to one listener. One value per run here; the CLI flag is repeatable.',
    },
    {
      flag: '--bearer-token',
      kind: 'scalar',
      label: 'Bearer token',
      placeholder: 'eyJ...',
      help: 'Default JWT injected for authenticate-cognito / authenticate-oidc actions.',
    },
    { flag: '--no-verify-auth', kind: 'boolean', label: 'Disable auth guard' },
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay the backing ECS task container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
  agentcore: [
    {
      flag: '--ws',
      kind: 'boolean',
      label: 'Stream over WebSocket (/ws)',
      help: "Stream over the agent's bidirectional /ws endpoint instead of POST /invocations (one-shot from studio: the event is the first frame, received frames are the response). Ignored for an MCP runtime.",
    },
    {
      flag: '--sigv4',
      kind: 'boolean',
      label: 'Sign request with SigV4',
      help: 'Sign the invocation with AWS SigV4 (service bedrock-agentcore) using the resolved credentials. Ignored on a JWT-protected runtime.',
    },
    {
      flag: '--bearer-token',
      kind: 'scalar',
      label: 'Bearer token',
      placeholder: 'eyJ...',
      help: "Bearer JWT to present when the runtime declares a customJwtAuthorizer (verified against the runtime's OIDC discovery URL, then forwarded).",
    },
    {
      flag: '--session-id',
      kind: 'scalar',
      label: 'Session id',
      placeholder: 'auto (random UUID)',
      help: 'AgentCore runtime session id header value. Defaults to a random UUID when blank.',
    },
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
  'agentcore-ws': [
    {
      flag: '--bearer-token',
      kind: 'scalar',
      label: 'Bearer token',
      placeholder: 'eyJ...',
      help: "Bearer JWT to present when the runtime declares a customJwtAuthorizer (verified against the runtime's OIDC discovery URL, then injected on every container /ws upgrade).",
    },
    {
      flag: '--no-verify-auth',
      kind: 'boolean',
      label: 'Skip JWT verification',
      help: 'Skip inbound JWT verification even when the runtime declares a customJwtAuthorizer (local-dev escape hatch). A bearer token, if given, is still forwarded.',
    },
    {
      flag: '--session-id',
      kind: 'scalar',
      label: 'Session id',
      placeholder: 'auto (random UUID per connection)',
      help: 'Pin one AgentCore session id for every connection. Defaults to a fresh random UUID per connection when blank.',
    },
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
  ecs: [
    {
      flag: '--max-tasks',
      kind: 'scalar',
      label: 'Max replicas',
      placeholder: '1',
      inputType: 'number',
    },
    {
      flag: '--host-port',
      kind: 'repeat-pair',
      label: 'Container port publish',
      sep: '=',
      leftPlaceholder: 'containerPort',
      rightPlaceholder: 'hostPort',
    },
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay the task container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
  'ecs-task': [
    {
      flag: '--host-port',
      kind: 'repeat-pair',
      label: 'Container port publish',
      sep: '=',
      leftPlaceholder: 'containerPort',
      rightPlaceholder: 'hostPort',
    },
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay the task container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
  cloudfront: [
    { flag: '--tls', kind: 'boolean', label: 'TLS (terminate HTTPS locally)' },
    {
      flag: '--tls-cert',
      kind: 'scalar',
      label: 'TLS cert',
      placeholder: './cert.pem',
      showWhen: '--tls',
    },
    {
      flag: '--tls-key',
      kind: 'scalar',
      label: 'TLS key',
      placeholder: './key.pem',
      showWhen: '--tls',
    },
    {
      flag: '--origin',
      kind: 'repeat-pair',
      label: 'Origin source dir',
      sep: '=',
      leftPlaceholder: 'originId',
      rightPlaceholder: './dist',
      help: "Point a distribution origin at a local directory when cdk-local can't resolve its BucketDeployment source.",
    },
    {
      flag: '--env-vars',
      kind: 'env-kv',
      label: 'Env vars',
      sep: '=',
      leftPlaceholder: 'KEY',
      rightPlaceholder: 'value',
      help: 'Overlay the Lambda Function URL / Web Function endpoint origin container env vars — add KEY=VALUE rows or paste a JSON object.',
    },
  ],
};

function nonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function buildPerRunArgs(
  kind: StudioTargetKind,
  values: OptionValues | undefined
): string[] {
  if (values === undefined) return [];
  const specs = OPTION_SPECS[kind] ?? [];
  const byFlag = new Map(specs.map((s) => [s.flag, s]));

  for (const flag of Object.keys(values)) {
    if (!byFlag.has(flag)) {
      throw new Error(`Unknown option '${flag}' for target kind '${kind}'.`);
    }
  }

  const args: string[] = [];
  for (const spec of specs) {
    const value = values[spec.flag];
    if (value === undefined) continue;

    if (spec.kind === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new Error(`Option '${spec.flag}' must be a boolean.`);
      }
      if (value) args.push(spec.flag);
      continue;
    }

    if (spec.kind === 'scalar') {
      if (value !== '' && typeof value !== 'string') {
        throw new Error(`Option '${spec.flag}' must be a string.`);
      }
      if (spec.showWhen && values[spec.showWhen] !== true) continue;
      if (nonEmptyStr(value)) args.push(spec.flag, value.trim());
      continue;
    }

    if (spec.kind === 'env-kv') {
      if (!Array.isArray(value) && typeof value !== 'string') {
        throw new Error(`Option '${spec.flag}' must be KEY/VALUE rows or a JSON string.`);
      }
      continue;
    }

    if (!Array.isArray(value)) {
      throw new Error(`Option '${spec.flag}' must be an array of { left, right } rows.`);
    }
    for (const row of value) {
      if (typeof row !== 'object' || row === null) {
        throw new Error(`Option '${spec.flag}' rows must be objects.`);
      }
      const { left, right } = row as PairValue;
      if (!nonEmptyStr(left) && !nonEmptyStr(right)) continue;
      if (!nonEmptyStr(left) || !nonEmptyStr(right)) {
        throw new Error(
          `Option '${spec.flag}' rows need both sides (got '${left}${spec.sep}${right}').`
        );
      }
      args.push(spec.flag, `${left.trim()}${spec.sep}${right.trim()}`);
    }
  }
  return args;
}

export function resolveEnvVars(
  kind: StudioTargetKind,
  values: OptionValues | undefined
): Record<string, unknown> | undefined {
  if (values === undefined) return undefined;
  const spec = (OPTION_SPECS[kind] ?? []).find((s) => s.kind === 'env-kv');
  if (!spec) return undefined;
  const value = values[spec.flag];
  if (value === undefined) return undefined;

  if (Array.isArray(value)) {
    const flat: Record<string, string> = {};
    for (const row of value) {
      const { left, right } = (row ?? {}) as PairValue;
      if (nonEmptyStr(left))
        defineOwnKey(flat, left.trim(), typeof right === 'string' ? right : '');
    }
    return Object.keys(flat).length > 0 ? { Parameters: flat } : undefined;
  }

  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Env vars JSON is not valid JSON.');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Env vars JSON must be a JSON object.');
    }
    const obj = parsed as Record<string, unknown>;
    // Env values are strings, so any object value means a per-logical-id SAM shape.
    const isSamShape =
      'Parameters' in obj || Object.values(obj).some((v) => typeof v === 'object' && v !== null);
    return isSamShape ? obj : { Parameters: obj };
  }

  throw new Error(`Option '${spec.flag}' must be KEY/VALUE rows or a JSON object string.`);
}
