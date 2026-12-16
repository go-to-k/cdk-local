/**
 * The AWS Emulator side of a state read, when the stack's emulator copy may
 * have been deployed by more than one tool (go-to-k/cdk-local#1054): the
 * state-source flag names how the REAL-AWS copy was deployed, and the
 * emulator copy is found by asking every candidate source — AWS Emulator's
 * CloudFormation and, when the host opted in (`withSideAwareStateProvider`),
 * the host's own state built for the emulator side.
 *
 * Every `load` asks every candidate, so a copy deployed after an earlier read
 * (an `--watch` reload reuses the provider) is still caught. Exactly one has
 * the stack: it is read, with one info line per stack and source for the
 * command. Several have it: the read is refused, naming how each copy was
 * deployed. None has it: one warning names every candidate's reason, and
 * `getLastLoadError` returns the same text.
 *
 * Every method other than `load` answers for the candidate the latest
 * successful `load` read (before one, the first candidate that can be built):
 * a provider serves one stack (the dispatcher builds one per stack, and a
 * nested stack's parent gets its own), and the deployed-function env, role
 * ARNs, SSM template parameters and cross-stack exports belong to the
 * deployment that stack was read from. The provider is a plain writable
 * object: `withNestedStackParameters` replaces two of its methods.
 */

import { getLogger } from '../utils/logger.js';
import { displayStackName } from '../utils/ident-display.js';
import { describeAwsFailureForWarn, flattenToOneLine } from './credential-error.js';
import type { LocalStateProvider, LocalStateRecord } from './local-state-provider.js';
import type { ResolvedSsmParameters } from './ssm-parameter-resolver.js';
import type { CrossStackResolver } from './state-resolver.js';

/**
 * Which copy of a stack a side-aware host provider reads: the one deployed to
 * real AWS, or the one deployed into AWS Emulator.
 */
export type StateProviderSide = 'real' | 'emulator';

/** One source the emulator copy of a stack may be recorded in. */
export interface EmulatorStateCandidate {
  /** The flag naming the source's format, for the info line and errors. */
  flag: string;
  /** How a user removes this copy from AWS Emulator, for the refusal. */
  destroyHint?: string | undefined;
  /**
   * Builds the provider on the first read, once it succeeds. A throw (no
   * region for CloudFormation, say) leaves the candidate out of that read; the
   * reason joins the warning a read that found nothing prints, and the next
   * read tries again.
   */
  create: () => LocalStateProvider | Promise<LocalStateProvider>;
}

/** Thrown when more than one candidate has the stack's emulator copy. */
export class AmbiguousEmulatorStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousEmulatorStateError';
  }
}

interface Candidate extends EmulatorStateCandidate {
  built?: Promise<LocalStateProvider | undefined> | undefined;
  provider?: LocalStateProvider;
  /** Why the provider could not be built. */
  skipped?: string | undefined;
}

/**
 * A failure's text for a line a third party may read: an error `trusted`
 * accepts (the dispatcher's own configuration error, by class) verbatim,
 * anything else through the AWS-failure policy (a modeled service message
 * kept, any other text withheld at warn and logged at debug).
 */
function describeFailure(flag: string, err: unknown, trusted: (err: unknown) => boolean): string {
  if (err instanceof Error && trusted(err)) return flattenToOneLine(err.message);
  return describeAwsFailureForWarn(err, `${flag} state source`);
}

/** Options of {@link createEmulatorStateDetector}. */
export interface EmulatorStateDetectorOptions {
  /** Errors whose message is the caller's own, safe to print verbatim. */
  isTrustedError?: (err: unknown) => boolean;
  /**
   * Leave the miss to the caller: the mixed-mode merge prints one warning
   * quoting `getLastLoadError` when it reports the stack at all, and calls
   * {@link warnDeferredEmulatorMiss} when it does not, so exactly one warning
   * prints either way.
   */
  quietMiss?: boolean;
}

/** A quiet detector's own miss warning, for the merge to print when it reports nothing. */
const deferredMisses = new WeakMap<LocalStateProvider, (stackName: string) => boolean>();

/**
 * Print `provider`'s miss warning for `stackName` if it is a quiet detector
 * that missed the stack and the caller reported nothing itself. Returns
 * whether a warning printed: `false` for any other provider (a host's own, a
 * plain CloudFormation one), which reports its own misses.
 */
export function warnDeferredEmulatorMiss(provider: LocalStateProvider, stackName: string): boolean {
  return deferredMisses.get(provider)?.(stackName) ?? false;
}

/** Stacks and sources announced in this process: one line each per command. */
const announced = new Set<string>();

/** Test hook: forget what {@link createEmulatorStateDetector} announced. */
export function resetEmulatorStateAnnouncements(): void {
  announced.clear();
}

/** See the module comment. `label` starts its warnings. */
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
    // Run after the assignment, so a failure can clear it for the next read.
    c.built ??= Promise.resolve().then(async () => {
      try {
        const built = await c.create();
        // Disposed while it was being built: nothing will dispose it later.
        if (disposed) built.dispose();
        else c.provider = built;
        c.skipped = undefined;
      } catch (err) {
        c.skipped = describeFailure(c.flag, err, trusted);
        // Built again on the next read: a reload may find it buildable.
        c.built = undefined;
      }
      return c.provider;
    });
    return c.built;
  };
  let current: Candidate | undefined;
  let missReason: string | undefined;
  const warnedMiss = new Set<string>();
  // The latest miss per stack, held for the merge under `quietMiss`.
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
