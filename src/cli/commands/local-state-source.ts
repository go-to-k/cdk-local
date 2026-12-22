import { CfnLocalStateProvider } from '../../local/cfn-local-state-provider.js';
import {
  createMixedModeStateProvider,
  withRealSideRoleLookups,
} from '../../local/aws-emulator-mixed-mode.js';
import { getActiveWorkloadAwsWiring } from '../../local/workload-aws-wiring.js';
import { awsEmulatorRealServices, type AwsEmulatorWorkload } from '../../utils/aws-proxy.js';
import { getEmbedConfig } from '../../local/embed-config.js';
import { resolveProfileRegion } from '../../utils/profile-region.js';
import { namedEnvAwsRegion, regionOrAmbientDefault } from '../../utils/ambient-default-region.js';
import type { LocalStateProvider } from '../../local/local-state-provider.js';
import { registeredStack } from '../../synthesis/nested-stacks.js';
import { nestedStackChain, withNestedStackParameters } from '../../local/nested-stack-state.js';
import {
  createEmulatorStateDetector,
  type EmulatorStateCandidate,
  type StateProviderSide,
} from '../../local/emulator-state-source.js';

export interface LocalStateSourceOptions {
  fromCfnStack?: string | boolean;
  region?: string;
  profile?: string;
  stackRegion?: string;
  [key: string]: unknown;
}

export interface LocalStateProviderBehavior {
  workload?: AwsEmulatorWorkload | undefined;
  side?: StateProviderSide | undefined;
}

export type LocalStateProviderFactory = (
  options: LocalStateSourceOptions,
  behavior: LocalStateProviderBehavior
) => LocalStateProvider;

export type ExtraStateProviders = Record<string, LocalStateProviderFactory>;

const TRUSTED = { isTrustedError: (err: unknown): boolean => err instanceof LocalStateSourceError };

const SIDE_AWARE = Symbol.for('cdk-local.sideAwareStateProvider');

export function withSideAwareStateProvider(
  factory: LocalStateProviderFactory,
  opts: SideAwareStateProviderOptions = {}
): LocalStateProviderFactory {
  const marked: LocalStateProviderFactory = (options, behavior) => factory(options, behavior);
  (marked as unknown as Record<symbol, SideAwareStateProviderOptions>)[SIDE_AWARE] = { ...opts };
  return marked;
}

export interface SideAwareStateProviderOptions {
  destroyHint?: string;
}

function sideAwareOptions(
  factory: LocalStateProviderFactory | undefined
): SideAwareStateProviderOptions | undefined {
  const value = (factory as unknown as Record<symbol, unknown> | undefined)?.[SIDE_AWARE];
  return typeof value === 'object' && value !== null
    ? (value as SideAwareStateProviderOptions)
    : undefined;
}

export function isSideAwareStateProvider(factory: LocalStateProviderFactory | undefined): boolean {
  return sideAwareOptions(factory) !== undefined;
}

function sideAwareDestroyHint(factory: LocalStateProviderFactory | undefined): string | undefined {
  return sideAwareOptions(factory)?.destroyHint;
}

export function resolveCfnStackName(fromCfnStack: string | boolean, stackName: string): string {
  if (typeof fromCfnStack === 'string') return fromCfnStack;
  return stackName;
}

export function deployedStackName(
  opts: Pick<LocalStateSourceOptions, 'fromCfnStack'>,
  stackName: string
): string | undefined {
  // A nested stack's deployed name is CloudFormation-generated: leave AWS::StackName unresolved
  // rather than guess.
  if (registeredStack(stackName)?.nestedStack !== undefined) return undefined;
  return resolveCfnStackName(opts.fromCfnStack ?? false, stackName);
}

export function deployedStackNamePseudo(
  opts: Pick<LocalStateSourceOptions, 'fromCfnStack'>,
  stackName: string
): { stackName?: string } {
  const name = deployedStackName(opts, stackName);
  return name === undefined ? {} : { stackName: name };
}

export function isCfnFlagPresent(opts: Pick<LocalStateSourceOptions, 'fromCfnStack'>): boolean {
  const v = opts.fromCfnStack;
  return v !== undefined && v !== false;
}

export function hasExtraStateProviderActive(
  options: object,
  extraStateProviders: ExtraStateProviders | undefined
): boolean {
  if (!extraStateProviders) return false;
  const bag = options as Record<string, unknown>;
  return Object.keys(extraStateProviders).some((key) => Boolean(bag[key]));
}

export function isStateSourceActive(
  options: Pick<LocalStateSourceOptions, 'fromCfnStack'>,
  extraStateProviders: ExtraStateProviders | undefined
): boolean {
  return isCfnFlagPresent(options) || hasExtraStateProviderActive(options, extraStateProviders);
}

export function activeStateSourceFlag(
  options: Pick<LocalStateSourceOptions, 'fromCfnStack'>,
  extraStateProviders: ExtraStateProviders | undefined
): string | undefined {
  if (isCfnFlagPresent(options)) return '--from-cfn-stack';
  if (!extraStateProviders) return undefined;
  const bag = options as Record<string, unknown>;
  const key = Object.keys(extraStateProviders).find((k) => Boolean(bag[k]));
  return key === undefined ? undefined : toFlagName(key);
}

export function stateSourceFlagNames(
  extraStateProviders: ExtraStateProviders | undefined
): string[] {
  return ['--from-cfn-stack', ...Object.keys(extraStateProviders ?? {}).map(toFlagName)];
}

/** Spread FIRST so the caller's explicit keys win. */
export function hostStateSourceFields(
  options: object,
  extraStateProviders: ExtraStateProviders | undefined
): Record<string, unknown> {
  if (!extraStateProviders || Object.keys(extraStateProviders).length === 0) return {};
  return { ...(options as Record<string, unknown>) };
}

export function resolveCfnRegion(
  options: Pick<LocalStateSourceOptions, 'stackRegion' | 'region'>,
  synthRegion: string | undefined
): string {
  const region =
    options.stackRegion ??
    options.region ??
    namedEnvAwsRegion() ??
    process.env['AWS_DEFAULT_REGION'] ??
    regionOrAmbientDefault(synthRegion);
  if (region === undefined) {
    throw new LocalStateSourceError(
      '--from-cfn-stack requires a region to query CloudFormation. ' +
        'Set one of: --stack-region <region>, --region <region>, AWS_REGION env var, AWS_DEFAULT_REGION env var, or an env.region on the target CDK stack.'
    );
  }
  return region;
}

export async function resolveCfnFallbackRegion(
  options: Pick<LocalStateSourceOptions, 'fromCfnStack' | 'profile'>,
  synthRegion: string | undefined
): Promise<string | undefined> {
  if (synthRegion !== undefined) return synthRegion;
  if (!isCfnFlagPresent(options)) return undefined;
  return resolveProfileRegion(options.profile);
}

export class LocalStateSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalStateSourceError';
  }
}

export function rejectExplicitCfnStackWithMultipleStacks(
  options: Pick<LocalStateSourceOptions, 'fromCfnStack'>,
  routedStackCount: number
): void {
  if (routedStackCount <= 1) return;
  if (typeof options.fromCfnStack !== 'string') return;
  throw new LocalStateSourceError(
    `--from-cfn-stack <name> cannot be used with multiple routed stacks (got ${routedStackCount}). ` +
      'An explicit CFn stack name applies to one stack only and would silently mismap logical IDs across siblings. ' +
      `Use bare --from-cfn-stack (each stack uses its own name as the CFn stack name) or run one ${getEmbedConfig().binaryName} invocation per stack.`
  );
}

export function createLocalStateProvider(
  options: LocalStateSourceOptions,
  stackName: string,
  synthRegion: string | undefined,
  extraStateProviders?: ExtraStateProviders,
  behavior: LocalStateProviderBehavior = {}
): LocalStateProvider | undefined {
  const stack = registeredStack(stackName);
  const nested = stack?.nestedStack ? nestedStackChain(stack, registeredStack) : undefined;
  const provider = createStackStateProvider(
    options,
    stackName,
    synthRegion,
    extraStateProviders,
    behavior,
    nested
  );
  if (!provider || !nested) return provider;
  return withNestedStackParameters(provider, stackName, (parent) =>
    createLocalStateProvider(options, parent.stackName, synthRegion, extraStateProviders, behavior)
  );
}

function createStackStateProvider(
  options: LocalStateSourceOptions,
  stackName: string,
  synthRegion: string | undefined,
  extraStateProviders: ExtraStateProviders | undefined,
  behavior: LocalStateProviderBehavior,
  nested: { root: string; path: string[] } | undefined
): LocalStateProvider | undefined {
  const cfnStackOpt = options.fromCfnStack;
  const cfnFlagPresent = isCfnFlagPresent(options);

  const activeExtras: string[] = [];
  if (extraStateProviders) {
    for (const key of Object.keys(extraStateProviders)) {
      if (options[key]) {
        activeExtras.push(key);
      }
    }
  }
  if (cfnFlagPresent && activeExtras.length > 0) {
    throw new LocalStateSourceError(
      `--from-cfn-stack is mutually exclusive with ${activeExtras.map(toFlagName).join(', ')}. ` +
        'Pick one state source.'
    );
  }
  if (activeExtras.length > 1) {
    throw new LocalStateSourceError(
      `state-source flags are mutually exclusive: ${activeExtras.map(toFlagName).join(', ')}. ` +
        'Pick one.'
    );
  }

  if (cfnStackOpt === '') {
    throw new LocalStateSourceError(
      '--from-cfn-stack requires a non-empty stack name when an explicit value is provided. ' +
        'Drop the value to use the resolved stack name, or pass --from-cfn-stack <name>.'
    );
  }

  const sideAware = Object.keys(extraStateProviders ?? {}).filter((key) =>
    isSideAwareStateProvider(extraStateProviders![key])
  );
  const hostCandidate = (key: string): EmulatorStateCandidate => ({
    flag: toFlagName(key),
    destroyHint: sideAwareDestroyHint(extraStateProviders![key]),
    create: () => extraStateProviders![key]!(options, { ...behavior, side: 'emulator' }),
  });
  const nestedPath = nested?.path;
  const wiring = getActiveWorkloadAwsWiring();
  const mixed = wiring?.mixed;
  // A command can activate forward wiring without --aws-emulator, and that reads real AWS only.
  const emulatorActive = mixed !== undefined || wiring?.mode === 'emulator';
  const cfnProvider = (
    cfnStackName: string,
    region: string,
    emulatorSide: boolean,
    quietMiss: boolean
  ): CfnLocalStateProvider =>
    new CfnLocalStateProvider({
      cfnStackName,
      ...(nestedPath !== undefined && { nestedPath }),
      region,
      ...(emulatorSide && mixed
        ? {
            endpointOverride: mixed.emulatorClientOverride,
            label: '--from-cfn-stack (AWS Emulator)',
          }
        : {
            ...(options.profile !== undefined && { profile: options.profile }),
            ...(behavior.workload !== undefined && { workload: behavior.workload }),
          }),
      ...(quietMiss && { quietMiss }),
    });
  // With no routing installed, except no service, so names fail closed to the emulator.
  const mixedOf = (
    emulator: (merged: boolean) => LocalStateProvider,
    real: () => LocalStateProvider
  ): LocalStateProvider => {
    const realServices = awsEmulatorRealServices(behavior.workload) ?? [];
    if (realServices.length === 0) return withRealSideRoleLookups(emulator(false), real);
    const realSide = real();
    const emulatorSide = emulator(true);
    const merged = createMixedModeStateProvider({
      emulator: emulatorSide,
      real: realSide,
      realServices,
    });
    const ssmSide = realServices.includes('SSM') ? realSide : emulatorSide;
    merged.resolveTemplateSsmParameters = async (template) =>
      (await ssmSide.resolveTemplateSsmParameters?.(template)) ?? {
        values: {},
        secureStringLogicalIds: [],
      };
    return merged;
  };

  if (cfnFlagPresent) {
    const cfnStackName = resolveCfnStackName(
      cfnStackOpt as string | boolean,
      nested?.root ?? stackName
    );
    const hosts = typeof cfnStackOpt === 'string' ? [] : sideAware;
    if (hosts.length === 0 || !emulatorActive) {
      const region = resolveCfnRegion(options, synthRegion);
      if (!mixed) return cfnProvider(cfnStackName, region, false, false);
      return mixedOf(
        () => cfnProvider(cfnStackName, region, true, false),
        () => cfnProvider(cfnStackName, region, false, false)
      );
    }
    // Resolve the region only when CloudFormation is read, so a host's copy is still found without
    // one.
    const label = '--from-cfn-stack (AWS Emulator)';
    const emulatorCopy = (emulatorSide: boolean, quietMiss = false): LocalStateProvider =>
      createEmulatorStateDetector(
        [
          {
            flag: '--from-cfn-stack',
            destroyHint: 'cdk destroy against AWS Emulator',
            create: () =>
              cfnProvider(cfnStackName, resolveCfnRegion(options, synthRegion), emulatorSide, true),
          },
          ...hosts.map(hostCandidate),
        ],
        label,
        { ...TRUSTED, quietMiss }
      );
    if (!mixed) return emulatorCopy(false);
    return mixedOf(
      (merged) => emulatorCopy(true, merged),
      () => cfnProvider(cfnStackName, resolveCfnRegion(options, synthRegion), false, false)
    );
  }

  if (activeExtras.length === 1) {
    const key = activeExtras[0]!;
    const factory = extraStateProviders![key]!;
    if (!isSideAwareStateProvider(factory) || !emulatorActive) {
      return factory(options, behavior);
    }
    const cfnCandidate = (emulatorSide: boolean): EmulatorStateCandidate => ({
      flag: '--from-cfn-stack',
      destroyHint: 'cdk destroy against AWS Emulator',
      create: async () =>
        cfnProvider(
          nested?.root ?? stackName,
          resolveCfnRegion(
            options,
            await resolveCfnFallbackRegion({ ...options, fromCfnStack: true }, synthRegion)
          ),
          emulatorSide,
          true
        ),
    });
    const emulatorCopy = (emulatorSide: boolean, quietMiss = false): LocalStateProvider =>
      createEmulatorStateDetector(
        [
          hostCandidate(key),
          ...sideAware.filter((k) => k !== key).map(hostCandidate),
          cfnCandidate(emulatorSide),
        ],
        `${toFlagName(key)} (AWS Emulator)`,
        { ...TRUSTED, quietMiss }
      );
    if (!mixed) return emulatorCopy(false);
    return mixedOf(
      (merged) => emulatorCopy(true, merged),
      () => factory(options, { ...behavior, side: 'real' })
    );
  }

  return undefined;
}

export const UNNAMED_WORKLOAD: AwsEmulatorWorkload = Object.freeze({});

export interface WorkloadRouteGroup<T> {
  realServices: string[];
  workload: AwsEmulatorWorkload;
  items: T[];
}

export function groupWorkloadsRoutedApart<T>(
  items: readonly T[],
  workloadOf: (item: T) => AwsEmulatorWorkload
): WorkloadRouteGroup<T>[] {
  const base = awsEmulatorRealServices(UNNAMED_WORKLOAD);
  if (base === undefined) return [];
  const baseKey = base.join(',');
  const groups = new Map<string, WorkloadRouteGroup<T>>();
  for (const item of items) {
    const workload = workloadOf(item);
    const realServices = awsEmulatorRealServices(workload) ?? base;
    const key = realServices.join(',');
    if (key === baseKey) continue;
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { realServices, workload, items: [item] });
  }
  return [...groups.values()];
}

function toFlagName(field: string): string {
  return '--' + field.replace(/([A-Z])/g, '-$1').toLowerCase();
}
