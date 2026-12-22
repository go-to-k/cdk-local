import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import type { CrossStackResolver } from './state-resolver.js';
import type { ResolvedSsmParameters } from './ssm-parameter-resolver.js';

export interface LocalStateRecord {
  /** The CFn provider leaves `attributes` empty: ListStackResources returns no attribute values. */
  resources: Record<string, ResourceState>;
  outputs: Record<string, string>;
  region: string;
  /**
   * True when real AWS was unreadable: "real-aws" resources carry EMULATOR names; never send those
   * to real AWS.
   */
  realSideUnread?: boolean;
  /**
   * Logical IDs read from real AWS. When present, trust a record's role only if its ID is listed;
   * when absent, provenance is unknown and this check does not apply.
   */
  realSideLogicalIds?: readonly string[];
}

/** `reason` is one line and never contains the value. */
export type AttributeReadback =
  | { value: unknown }
  | {
      reason: string;
      /**
       * Nothing was asked of AWS: the caller drops the value with its usual warning, adding no
       * cause.
       */
      notAttempted?: boolean;
    };

export interface LocalStateProvider {
  readonly label: string;
  load(stackName: string, synthRegion: string | undefined): Promise<LocalStateRecord | undefined>;
  buildCrossStackResolver(consumerRegion: string): Promise<CrossStackResolver | undefined>;
  /** Callers must never log the returned values. */
  resolveDeployedFunctionEnv?(
    functionPhysicalId: string
  ): Promise<Record<string, string> | undefined>;
  resolveLambdaExecutionRoleArn?(functionPhysicalId: string): Promise<string | undefined>;
  resolveAgentCoreRuntimeRoleArn?(runtimePhysicalId: string): Promise<string | undefined>;
  /** Never throws. Callers must never log the values. */
  resolveTemplateSsmParameters?(template: CloudFormationTemplate): Promise<ResolvedSsmParameters>;
  /** Never throws; read each resource at most once per run. Callers never log the value. */
  resolveAttribute?(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    attribute: string
  ): Promise<AttributeReadback>;
  /** A successful load() must clear the recorded error. */
  getLastLoadError?(): string | undefined;
  /** Must be idempotent; the CLI layer always calls it in the outer `finally`. */
  dispose(): void;
}
