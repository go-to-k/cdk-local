/**
 * Every load asks every candidate. The provider must stay a writable object:
 * withNestedStackParameters replaces two of its methods.
 */

import { getLogger } from '../utils/logger.js';
import { displayStackName } from '../utils/ident-display.js';
import { describeAwsFailureForWarn, flattenToOneLine } from './credential-error.js';
import type { LocalStateProvider, LocalStateRecord } from './local-state-provider.js';
import type { ResolvedSsmParameters } from './ssm-parameter-resolver.js';
import type { CrossStackResolver } from './state-resolver.js';

export type StateProviderSide = 'real' | 'emulator';

export interface EmulatorStateCandidate {
  flag: string;
  destroyHint?: string | undefined;
  create: () => LocalStateProvider | Promise<LocalStateProvider>;
}

export class AmbiguousEmulatorStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousEmulatorStateError';
  }
}

interface Candidate extends EmulatorStateCandidate {
  built?: Promise<LocalStateProvider | undefined> | undefined;
  provider?: LocalStateProvider;
  skipped?: string | undefined;
}

/**
 * Only trusted errors are printed verbatim; other error text may be unsafe and goes through the
 * AWS-failure policy.
 */
function describeFailure(flag: string, err: unknown, trusted: (err: unknown) => boolean): string {
  if (err instanceof Error && trusted(err)) return flattenToOneLine(err.message);
  return describeAwsFailureForWarn(err, `${flag} state source`);
}

export interface EmulatorStateDetectorOptions {
  isTrustedError?: (err: unknown) => boolean;
  /**
   * With quietMiss the caller must report the miss or call warnDeferredEmulatorMiss, so exactly
   * one warning prints.
   */
  quietMiss?: boolean;
}

const deferredMisses = new WeakMap<LocalStateProvider, (stackName: string) => boolean>();

export function warnDeferredEmulatorMiss(provider: LocalStateProvider, stackName: string): boolean {
  return deferredMisses.get(provider)?.(stackName) ?? false;
}

const announced = new Set<string>();

export function resetEmulatorStateAnnouncements(): void {
  announced.clear();
}

export function createEmulatorStateDetector(
  candidates: readonly EmulatorStateCandidate[],
  label: string,
  opts: EmulatorStateDetectorOptions = {}
): LocalStateProvider {
  const trusted = opts.isTrustedError ?? ((): boolean => false);
  const all: Candidate[] = candidates.map((c) => ({ ...c }));
  if (all.length === 0) throw new Error('createEmulatorStateDetector needs at least one candidate');
  let disposed = false;
  const live = (): void => {
    if (disposed) throw new Error('AWS Emulator state detector used after dispose()');
  };
  const instance = (c: Candidate): Promise<LocalStateProvider | undefined> => {
    // The callback runs after the ??= assignment, so a failure can clear c.built for the next
    // read.
    c.built ??= Promise.resolve().then(async () => {
      try {
        const built = await c.create();
        if (disposed) built.dispose();
        else c.provider = built;
        c.skipped = undefined;
      } catch (err) {
        c.skipped = describeFailure(c.flag, err, trusted);
        c.built = undefined;
      }
      return c.provider;
    });
    return c.built;
  };
  let current: Candidate | undefined;
  let missReason: string | undefined;
  const warnedMiss = new Set<string>();
  const lastMiss = new Map<string, string>();
  const warnMiss = (stackName: string, reason: string): void => {
    if (warnedMiss.has(stackName)) return;
    warnedMiss.add(stackName);
    getLogger().warn(`${label}: ${reason}. Falling back.`);
  };
  const active = async (): Promise<LocalStateProvider | undefined> => {
    live();
    if (current?.provider) return current.provider;
    for (const c of all) {
      const p = await instance(c);
      if (p) return p;
    }
    return undefined;
  };

  const provider: LocalStateProvider = {
    label,
    async load(stackName, synthRegion): Promise<LocalStateRecord | undefined> {
      live();
      missReason = undefined;
      const results = await Promise.all(
        all.map(async (c) => {
          const p = await instance(c);
          if (!p) return { c, record: undefined, why: c.skipped };
          try {
            const record = await p.load(stackName, synthRegion);
            return { c, record, why: record ? undefined : p.getLastLoadError?.() };
          } catch (err) {
            return { c, record: undefined, why: describeFailure(c.flag, err, trusted) };
          }
        })
      );
      const present = results.filter((r) => r.record !== undefined);
      if (present.length > 1) {
        throw new AmbiguousEmulatorStateError(
          `Stack ${displayStackName(stackName)} is deployed into AWS Emulator in more than one way, and ` +
            'either copy could be the one meant: ' +
            present
              .map(
                ({ c }) =>
                  `as ${c.flag} reads it` +
                  (c.destroyHint ? ` (remove it with ${c.destroyHint})` : '')
              )
              .join('; ') +
            '. Destroy one of them in AWS Emulator, then run again.'
        );
      }
      const hit = present[0];
      if (!hit) {
        current = undefined;
        missReason =
          `no AWS Emulator copy of stack ${displayStackName(stackName)} in any source (` +
          results.map((r) => `${r.c.flag}: ${r.why ?? 'no record of the stack'}`).join('; ') +
          ')';
        if (!opts.quietMiss) warnMiss(stackName, missReason);
        else lastMiss.set(stackName, missReason);
        return undefined;
      }
      current = hit.c;
      const key = `${stackName}\0${hit.c.flag}`;
      if (!announced.has(key)) {
        announced.add(key);
        getLogger().info(
          `Stack ${displayStackName(stackName)}: AWS Emulator copy read as deployed by ${hit.c.flag}.`
        );
      }
      return hit.record;
    },
    async buildCrossStackResolver(consumerRegion): Promise<CrossStackResolver | undefined> {
      return (await active())?.buildCrossStackResolver(consumerRegion);
    },
    async resolveDeployedFunctionEnv(id): Promise<Record<string, string> | undefined> {
      return (await active())?.resolveDeployedFunctionEnv?.(id);
    },
    async resolveLambdaExecutionRoleArn(id): Promise<string | undefined> {
      return (await active())?.resolveLambdaExecutionRoleArn?.(id);
    },
    async resolveAgentCoreRuntimeRoleArn(id): Promise<string | undefined> {
      return (await active())?.resolveAgentCoreRuntimeRoleArn?.(id);
    },
    async resolveAttribute(logicalId, resourceType, physicalId, attribute) {
      const source = await active();
      if (!source?.resolveAttribute) {
        return {
          reason: 'the AWS Emulator state source cannot read attributes back',
          notAttempted: true,
        };
      }
      return source.resolveAttribute(logicalId, resourceType, physicalId, attribute);
    },
    async resolveTemplateSsmParameters(template): Promise<ResolvedSsmParameters> {
      const own = await (await active())?.resolveTemplateSsmParameters?.(template);
      return own ?? { values: {}, secureStringLogicalIds: [] };
    },
    getLastLoadError(): string | undefined {
      live();
      return missReason ?? current?.provider?.getLastLoadError?.();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      let failure: unknown;
      for (const c of all) {
        try {
          c.provider?.dispose();
        } catch (err) {
          failure ??= err;
        }
      }
      if (failure !== undefined) throw failure;
    },
  };
  if (opts.quietMiss) {
    deferredMisses.set(provider, (stackName) => {
      const reason = lastMiss.get(stackName);
      if (reason === undefined) return false;
      warnMiss(stackName, reason);
      return true;
    });
  }
  return provider;
}
