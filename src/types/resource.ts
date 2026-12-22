export interface CloudFormationTemplate {
  AWSTemplateFormatVersion?: string;
  Description?: string;
  Parameters?: Record<string, TemplateParameter>;
  Resources: Record<string, TemplateResource>;
  Outputs?: Record<string, TemplateOutput>;
  Conditions?: Record<string, unknown>;
  Mappings?: Record<string, unknown>;
  Transform?: unknown;
  Rules?: Record<string, unknown>;
}

export interface TemplateParameter {
  Type: string;
  Default?: unknown;
  Description?: string;
  AllowedValues?: unknown[];
  AllowedPattern?: string;
  ConstraintDescription?: string;
}

export interface TemplateResource {
  Type: string;
  Properties?: Record<string, unknown>;
  DependsOn?: string | readonly string[];
  Condition?: string;
  Metadata?: Record<string, unknown>;
  CreationPolicy?: Record<string, unknown>;
  UpdatePolicy?: Record<string, unknown>;
  DeletionPolicy?: 'Delete' | 'Retain' | 'Snapshot';
  UpdateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot';
}

export interface TemplateOutput {
  Value: unknown;
  Description?: string;
  Export?: {
    Name: string;
  };
}

export interface ResourceCreateResult {
  physicalId: string;
  attributes?: Record<string, unknown>;
}

export interface ResourceUpdateResult {
  physicalId: string;
  wasReplaced: boolean;
  attributes?: Record<string, unknown>;
}

export interface ResourceImportInput {
  logicalId: string;

  resourceType: string;

  cdkPath: string;

  stackName: string;

  region: string;

  properties: Record<string, unknown>;

  /** When set, verify this id and fetch its attributes; never search for another. */
  knownPhysicalId?: string;
}

export interface ResourceImportResult {
  physicalId: string;
  attributes?: Record<string, unknown>;
}

export interface DeleteContext {
  expectedRegion?: string | undefined;
  removeProtection?: boolean | undefined;
}

export interface ReadCurrentStateContext {
  /**
   * `properties` may hold unresolved intrinsics in state from older binaries; match literal values
   * only.
   */
  siblings?: Record<string, { resourceType: string; properties: Record<string, unknown> }>;
}

export interface ResourceProvider {
  /**
   * A type absent here counts as fully handled; otherwise unlisted properties can route
   * create/update to CC API. This map never affects DELETE routing.
   */
  handledProperties?: ReadonlyMap<string, ReadonlySet<string>>;

  /** Development-time annotation only; properties listed here do not trigger CC API fallback. */
  unhandledByDesign?: ReadonlyMap<string, ReadonlyMap<string, string>>;

  disableCcApiFallback?: boolean;

  /**
   * Set when an outer retry would break per-call state, e.g. Custom Resource pre-signed URL and
   * RequestId.
   */
  disableOuterRetry?: boolean;

  getMinResourceTimeoutMs?(): number;
  preparePropertiesForFallback?(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown>;

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>
  ): Promise<ResourceCreateResult>;

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Promise<ResourceUpdateResult>;

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void>;

  getAttribute?(physicalId: string, resourceType: string, attributeName: string): Promise<unknown>;

  readCurrentState?(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | undefined>;

  getDriftUnknownPaths?(resourceType: string): string[];

  /** Return null when nothing matches (skipped, not failed); throw on AWS errors. */
  import?(input: ResourceImportInput): Promise<ResourceImportResult | null>;
}

export interface ProviderRegistry {
  getProvider(resourceType: string): ResourceProvider;

  isSupported(resourceType: string): boolean;
}
