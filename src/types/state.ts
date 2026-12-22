/**
 * Bump when an older binary would mishandle new state, so it fails clearly; writers always emit
 * the current version.
 */
export type StateSchemaVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export const STATE_SCHEMA_VERSION_LEGACY: StateSchemaVersion = 1;
export const STATE_SCHEMA_VERSION_CURRENT: StateSchemaVersion = 7;

export const STATE_SCHEMA_VERSIONS_READABLE: readonly StateSchemaVersion[] = [1, 2, 3, 4, 5, 6, 7];

/** Only `Fn::ImportValue` is recorded; `Fn::GetStackOutput` is deliberately a weak reference. */
export interface StateImportEntry {
  sourceStack: string;
  sourceRegion: string;
  exportName: string;
}

export interface StackState {
  version: StateSchemaVersion;

  stackName: string;

  region?: string;

  resources: Record<string, ResourceState>;

  outputs: Record<string, unknown>;

  imports?: StateImportEntry[];

  parentStack?: string;

  parentLogicalId?: string;

  parentRegion?: string;

  lastModified: number;
}

export interface ResourceState {
  physicalId: string;

  resourceType: string;

  properties: Record<string, unknown>;

  observedProperties?: Record<string, unknown>;

  attributes?: Record<string, unknown>;

  dependencies?: string[];

  metadata?: Record<string, unknown>;

  /**
   * undefined means "not recorded", not Delete. Explicit `| undefined` lets an update clear the
   * value.
   */
  deletionPolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;

  updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;

  /**
   * Absent means 'sdk'. 'cc-api' is sticky: never auto-migrate it back, even once the SDK provider
   * supports the property.
   */
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
}

export interface LockInfo {
  owner: string;

  timestamp: number;

  expiresAt: number;

  operation?: string;
}

export type ChangeType = 'CREATE' | 'UPDATE' | 'DELETE' | 'NO_CHANGE';

export interface ResourceChange {
  logicalId: string;

  changeType: ChangeType;

  resourceType: string;

  currentProperties?: Record<string, unknown>;

  desiredProperties?: Record<string, unknown>;

  propertyChanges?: PropertyChange[];

  /**
   * CloudFormation attributes with no AWS API: apply by updating state only, but still classify as
   * UPDATE.
   */
  attributeChanges?: AttributeChange[];
}

export interface AttributeChange {
  attribute: 'DeletionPolicy' | 'UpdateReplacePolicy';
  oldValue: string | undefined;
  newValue: string | undefined;
}

export function shouldRetainResource(
  deletionPolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined
): boolean {
  return deletionPolicy === 'Retain' || deletionPolicy === 'RetainExceptOnCreate';
}

export interface PropertyChange {
  path: string;

  oldValue: unknown;

  newValue: unknown;

  requiresReplacement: boolean;
}
