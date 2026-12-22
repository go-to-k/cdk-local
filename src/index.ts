export {
  createLocalInvokeCommand,
  type CreateLocalInvokeCommandOptions,
} from './cli/commands/local-invoke.js';
export {
  createLocalInvokeAgentCoreCommand,
  type CreateLocalInvokeAgentCoreCommandOptions,
} from './cli/commands/local-invoke-agentcore.js';
export {
  createLocalStartApiCommand,
  type CreateLocalStartApiCommandOptions,
} from './cli/commands/local-start-api.js';
export {
  createLocalRunTaskCommand,
  type CreateLocalRunTaskCommandOptions,
} from './cli/commands/local-run-task.js';
export {
  createLocalStartServiceCommand,
  type CreateLocalStartServiceCommandOptions,
} from './cli/commands/local-start-service.js';
export {
  createLocalStartAlbCommand,
  type CreateLocalStartAlbCommandOptions,
} from './cli/commands/local-start-alb.js';
export {
  createLocalStartCloudFrontCommand,
  type CreateLocalStartCloudFrontCommandOptions,
} from './cli/commands/local-start-cloudfront.js';
export {
  createLocalStartAgentCoreCommand,
  type CreateLocalStartAgentCoreCommandOptions,
} from './cli/commands/local-start-agentcore.js';
export {
  createLocalStartWebFunctionCommand,
  type CreateLocalStartWebFunctionCommandOptions,
} from './cli/commands/local-start-web-function.js';
export {
  createLocalStartMicrovmCommand,
  type CreateLocalStartMicrovmCommandOptions,
} from './cli/commands/local-start-microvm.js';
export {
  createLocalListCommand,
  formatTargetListing,
  type CreateLocalListCommandOptions,
  type FormatTargetListingOptions,
} from './cli/commands/local-list.js';
export {
  createLocalStudioCommand,
  type CreateLocalStudioCommandOptions,
} from './cli/commands/local-studio.js';

export type {
  CdkAppSynthesizer,
  SynthesisOptions,
  SynthesisResult,
} from './synthesis/synthesizer.js';

export {
  listTargets,
  countTargets,
  type TargetEntry,
  type TargetListing,
} from './local/target-lister.js';

export {
  createLocalStateProvider,
  isCfnFlagPresent,
  rejectExplicitCfnStackWithMultipleStacks,
  resolveCfnRegion,
  resolveCfnFallbackRegion,
  resolveCfnStackName,
  LocalStateSourceError,
  withSideAwareStateProvider,
  type ExtraStateProviders,
  type LocalStateProviderBehavior,
  type LocalStateProviderFactory,
  type LocalStateSourceOptions,
  type SideAwareStateProviderOptions,
} from './cli/commands/local-state-source.js';
export {
  AmbiguousEmulatorStateError,
  type StateProviderSide,
} from './local/emulator-state-source.js';

export type { CdkLocalEmbedConfig, EmbedHostLogger } from './local/embed-config.js';
export { getEmbedConfig, resetEmbedConfig, setEmbedConfig } from './local/embed-config.js';

export type {
  AttributeReadback,
  LocalStateProvider,
  LocalStateRecord,
} from './local/local-state-provider.js';
export {
  substituteAgainstState,
  substituteAgainstStateAsync,
  substituteEnvVarsFromState,
  substituteEnvVarsFromStateAsync,
  type CrossStackResolver,
  type CrossStackSecretVerdict,
  type JudgedCrossStackValue,
  type SubstitutionContext,
  type StateEnvSubstitutionAudit,
  type PseudoParameters,
} from './local/state-resolver.js';

export {
  CfnLocalStateProvider,
  type CfnLocalStateProviderOptions,
} from './local/cfn-local-state-provider.js';

export {
  collectSsmParameterRefs,
  resolveSsmParameters,
  type SsmParameterRef,
  type ResolvedSsmParameters,
} from './local/ssm-parameter-resolver.js';

// Low-level building blocks are exported only from src/internal.ts, which carries no semver
// guarantee.
