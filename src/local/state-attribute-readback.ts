import type { ResourceState } from '../types/state.js';
import type { LocalStateProvider } from './local-state-provider.js';
import { getAttReads } from './secret-attributes.js';
import { displayIdent } from '../utils/ident-display.js';

const failures = new WeakMap<ResourceState, ReadonlyMap<string, string>>();

export function attributeReadbackFailure(
  record: ResourceState,
  attribute: string
): string | undefined {
  return failures.get(record)?.get(attribute);
}

export function uncapturedGetAttReads(
  resources: Readonly<Record<string, ResourceState>>,
  values: readonly unknown[],
  skip?: (resourceType: string, attribute: string) => boolean
): Array<[string, string]> {
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const value of values) {
    for (const [logicalId, attribute] of getAttReads(value)) {
      const key = `${logicalId}\0${attribute}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!Object.hasOwn(resources, logicalId)) continue;
      const record = resources[logicalId];
      if (!record || typeof record.physicalId !== 'string' || record.physicalId === '') continue;
      if (typeof record.resourceType !== 'string' || record.resourceType === '') continue;
      if (record.attributes && Object.hasOwn(record.attributes, attribute)) continue;
      if (skip?.(record.resourceType, attribute)) continue;
      out.push([logicalId, attribute]);
    }
  }
  return out;
}

/**
 * Call between `provider.load()` and `dispose()`; use the result only to substitute `values`, and
 * the loaded map for anything printable.
 */
export async function prefetchStateAttributes(
  provider: Pick<LocalStateProvider, 'resolveAttribute'> | undefined,
  resources: Record<string, ResourceState>,
  values: readonly unknown[],
  skip?: (resourceType: string, attribute: string) => boolean
): Promise<Record<string, ResourceState>> {
  const resolve = provider?.resolveAttribute?.bind(provider);
  if (!resolve) return resources;
  const reads = uncapturedGetAttReads(resources, values, skip);
  if (reads.length === 0) return resources;

  const results = await mapWithConcurrency(
    reads,
    READBACK_CONCURRENCY,
    async ([logicalId, attribute]) => {
      const record = resources[logicalId]!;
      try {
        return {
          logicalId,
          attribute,
          result: await resolve(logicalId, record.resourceType, record.physicalId, attribute),
        };
      } catch (err) {
        // Do not print the error message: it may be a credential-chain error.
        return {
          logicalId,
          attribute,
          result: { reason: `the read-back failed (${err instanceof Error ? err.name : 'error'})` },
        };
      }
    }
  );

  const out: Record<string, ResourceState> = { ...resources };
  const filled = new Map<string, Record<string, unknown>>();
  const failed = new Map<string, Map<string, string>>();
  for (const { logicalId, attribute, result } of results) {
    if ('value' in result) {
      let attrs = filled.get(logicalId);
      if (!attrs) filled.set(logicalId, (attrs = {}));
      Object.defineProperty(attrs, attribute, {
        value: result.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else if (result.notAttempted !== true) {
      let reasons = failed.get(logicalId);
      if (!reasons) failed.set(logicalId, (reasons = new Map()));
      reasons.set(attribute, result.reason);
    }
  }
  for (const logicalId of new Set([...filled.keys(), ...failed.keys()])) {
    const record = resources[logicalId]!;
    const copy: ResourceState = {
      ...record,
      attributes: { ...record.attributes, ...filled.get(logicalId) },
    };
    const reasons = failed.get(logicalId);
    if (reasons) failures.set(copy, reasons);
    Object.defineProperty(out, logicalId, {
      value: copy,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Keep low: `DescribeType` / `GetResource` have low per-account rate limits. */
const READBACK_CONCURRENCY = 5;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * A CloudFormation physical ID is not always Cloud Control's `primaryIdentifier`; never send a
 * wrong one.
 */
export function cloudControlIdentifierFor(
  resourceType: string,
  physicalId: string,
  typeInfo: { provisioningType?: string | undefined; primaryIdentifier?: readonly string[] }
): { identifier: string } | { reason: string } {
  const type = displayIdent(resourceType);
  if (typeInfo.provisioningType === 'NON_PROVISIONABLE') {
    return { reason: `${type} is not supported by Cloud Control` };
  }
  const fields = (typeInfo.primaryIdentifier ?? []).map((p) => p.replace(/^\/properties\//, ''));
  if (fields.length === 0) {
    return { reason: `the ${type} schema names no primary identifier` };
  }
  if (fields.length > 1) {
    return {
      reason:
        `Cloud Control identifies ${type} by ${fields.map((f) => displayIdent(f)).join(' + ')}, ` +
        'which the CloudFormation physical ID alone does not give',
    };
  }
  const field = fields[0]!;
  if (physicalId.includes('|')) {
    return {
      reason: `the physical ID is a composite, and Cloud Control identifies ${type} by ${displayIdent(field)} alone`,
    };
  }
  if (/arn$/i.test(field) && !physicalId.startsWith('arn:')) {
    return {
      reason: `Cloud Control identifies ${type} by ${displayIdent(field)}, and its physical ID is not an ARN`,
    };
  }
  return { identifier: physicalId };
}

export function attributeFromModel(
  model: Readonly<Record<string, unknown>>,
  attribute: string
): unknown {
  if (Object.hasOwn(model, attribute)) return present(model[attribute]);
  let current: unknown = model;
  for (const segment of attribute.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return present(current);
}

function present(value: unknown): unknown {
  return value === null ? undefined : value;
}
