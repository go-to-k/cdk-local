/**
 * `Fn::GetAtt` read-back for a state source that records no attributes
 * (go-to-k/cdk-local#1063).
 *
 * `--from-cfn-stack` builds every record from `ListStackResources`, which
 * returns physical IDs only, so `resolveGetAtt` (`state-resolver.ts`) finds
 * no attribute to substitute. {@link prefetchStateAttributes} closes that gap
 * for the values one command is about to substitute: it collects their
 * `Fn::GetAtt` reads, asks the provider's
 * {@link LocalStateProvider.resolveAttribute} for each attribute the record
 * did not capture, and returns a copy of the resource map with the answers
 * filled in. Every reader of a record's `attributes` (the substituter, the
 * ECS argv secret check, the credential classification) then sees them
 * exactly as it sees attributes a host's state recorded, so the existing
 * sync resolution runs unchanged and a secret-capable attribute is kept off
 * the `docker run` argv by the same type-based rule.
 *
 * A failed read leaves the attribute absent and records why
 * ({@link attributeReadbackFailure}); `resolveGetAtt` appends that cause to
 * its "attribute not captured" reason, so the existing warn-and-drop line
 * names it. Nothing here throws.
 *
 * The helpers that decide HOW a CloudFormation record is read back through
 * Cloud Control ({@link cloudControlIdentifierFor}, {@link attributeFromModel})
 * live here too, pure so they can be tested without an SDK.
 */

import type { ResourceState } from '../types/state.js';
import type { LocalStateProvider } from './local-state-provider.js';
import { getAttReads } from './secret-attributes.js';
import { displayIdent } from '../utils/ident-display.js';

/** Why the read-back of each attribute of a record failed, by attribute. */
const failures = new WeakMap<ResourceState, ReadonlyMap<string, string>>();

/**
 * Why reading `attribute` of `record` back from the deployed resource failed,
 * or `undefined` when no read-back was attempted for it (or it succeeded).
 */
export function attributeReadbackFailure(
  record: ResourceState,
  attribute: string
): string | undefined {
  return failures.get(record)?.get(attribute);
}

/**
 * The `[logicalId, attribute]` pairs of `values` that `resources` holds a
 * record for but whose attribute it did not capture, deduplicated.
 * `skip` filters a read out (the ECS argv path skips the secret-capable ones
 * it refuses anyway).
 */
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
 * `resources` with every attribute `values` read through `Fn::GetAtt` that
 * the record did not capture read back through `provider.resolveAttribute`.
 *
 * - Returns `resources` itself (no AWS call) when the provider has no
 *   read-back or no such attribute is read.
 * - Attributes are read concurrently (at most {@link READBACK_CONCURRENCY}
 *   at once); the provider caches per resource, so several attributes of one
 *   resource cost one read.
 * - Touched records are copied, never mutated: the provider's own record map
 *   (and any other caller holding it) is left as it was.
 *
 * Exported through `cdk-local/internal` for a host's own commands (#1072).
 * Call it after `provider.load()` and before `provider.dispose()`, with that
 * load's `resources`, then substitute exactly `values` against the result;
 * keep the loaded map for any other reader whose output can be printed.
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
        // The provider contract is never to throw; one that does still only
        // costs this attribute. The message is not printed: it may be a
        // credential-chain error (`credential-error.ts`).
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

/**
 * How many attribute reads run at once: enough to overlap the round trips of a
 * typical handful of resources, few enough that `DescribeType` /
 * `GetResource` (low per-account rate limits) are unlikely to throttle.
 */
const READBACK_CONCURRENCY = 5;

/** `items.map(fn)`, at most `limit` calls in flight, results in input order. */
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
 * The Cloud Control identifier of a CloudFormation record, or why it cannot
 * be given. Cloud Control addresses a resource by its type schema's
 * `primaryIdentifier`; the CloudFormation physical ID is that identifier for
 * most types but not all, and a wrong identifier is never sent:
 *
 * - a type Cloud Control does not provision (`NON_PROVISIONABLE`) is skipped;
 * - a composite identifier (more than one field, joined with `|` in schema
 *   order) is skipped: the physical ID is at most one of its fields;
 * - a single `...Arn` field is skipped when the physical ID is not an ARN
 *   (an `AWS::Events::Rule` physical ID is its name, its identifier its ARN);
 * - a physical ID carrying `|` is skipped (it is itself a composite).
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

/**
 * The value of `attribute` in a Cloud Control resource model: the property of
 * that exact name, else the dotted path (`Endpoint.Address`) into nested
 * objects. `undefined` when the model does not hold it (a write-only
 * property, or an attribute named differently from its model property).
 */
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
