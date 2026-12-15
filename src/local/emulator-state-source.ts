/**
 * The AWS Emulator side of a state read, when the stack's emulator copy may
 * have been deployed by more than one tool (go-to-k/cdk-local#1054): the
 * state-source flag names how the REAL-AWS copy was deployed, and the
 * emulator copy is found by asking every candidate source — AWS Emulator's
 * CloudFormation and, when the host opted in (`withSideAwareStateProvider`),
 * the host's own state built for the emulator side.
 *
 * Exactly one candidate has the stack: it is read, with one info line naming
 * it. Several have it: the read is refused, since either copy may be the one
 * the user meant. None has it: `load` returns `undefined` and
 * `getLastLoadError` names every candidate, so the caller's usual warning
 * carries each reason.
 *
 * Every method other than `load` answers for the candidate the latest
 * successful `load` read: a provider serves one stack (the dispatcher builds
 * one per stack, and a nested stack's parent gets its own), and the
 * deployed-function env, role ARNs, SSM template parameters and cross-stack
 * exports belong to the deployment that stack was read from. The provider is
 * a plain writable object: `withNestedStackParameters` replaces two of its
 * methods.
 */

import { getLogger } from '../utils/logger.js';
import { displayStackName } from '../utils/ident-display.js';
import { flattenToOneLine } from './credential-error.js';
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
  /**
   * Builds the provider, at most once, on the first read. A throw (no region
   * for CloudFormation, say) leaves the candidate out; its message joins the
   * reason a read found nothing.
   */
  create: () => LocalStateProvider;
}

/** Thrown when more than one candidate has the stack's emulator copy. */
export class AmbiguousEmulatorStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousEmulatorStateError';
  }
}

interface Candidate {
  flag: string;
  create: () => LocalStateProvider;
  provider?: LocalStateProvider;
  /** Why the provider could not be built. */
  skipped?: string;
}

/**
 * See the module comment. The first candidate answers every method until a
 * `load` finds the stack, and its label is the provider's until then.
 */
export function createEmulatorStateDetector(
  candidates: readonly EmulatorStateCandidate[]
): LocalStateProvider {
  const all: Candidate[] = candidates.map((c) => ({ flag: c.flag, create: c.create }));
  const first = all[0];
  if (!first) throw new Error('createEmulatorStateDetector needs at least one candidate');
  const instance = (c: Candidate): LocalStateProvider | undefined => {
    if (c.provider || c.skipped !== undefined) return c.provider;
    try {
      c.provider = c.create();
    } catch (err) {
      c.skipped = flattenToOneLine(err instanceof Error ? err.message : String(err));
    }
    return c.provider;
  };
  const read = new Map<string, Candidate>();
  const announced = new Set<string>();
  let current: Candidate | undefined;
  let missReason: string | undefined;
  // Until a read succeeds, answer with the first candidate that could be built.
  const active = (): LocalStateProvider | undefined =>
    current?.provider ?? all.map(instance).find((p) => p !== undefined);

  const provider: LocalStateProvider = {
    get label(): string {
      return active()?.label ?? first.flag;
    },
    async load(stackName, synthRegion): Promise<LocalStateRecord | undefined> {
      missReason = undefined;
      // A stack read once stays with its source; detect again only if it is gone.
      const known = read.get(stackName);
      if (known?.provider) {
        const record = await known.provider.load(stackName, synthRegion);
        if (record) {
          current = known;
          return record;
        }
      }
      const results = await Promise.all(
        all.map(async (c) => {
          const p = instance(c);
          return { c, record: p ? await p.load(stackName, synthRegion) : undefined };
        })
      );
      const present = results.filter((r) => r.record !== undefined);
      if (present.length > 1) {
        throw new AmbiguousEmulatorStateError(
          `Stack ${displayStackName(stackName)} is deployed into AWS Emulator in more than one way ` +
            `(${present.map((r) => r.c.flag).join(' and ')}), and either copy could be the one meant. ` +
            'Destroy one of them in AWS Emulator, then run again.'
        );
      }
      const hit = present[0];
      if (!hit) {
        current = undefined;
        missReason =
          `no AWS Emulator copy of stack ${displayStackName(stackName)} in any source (` +
          results
            .map(
              ({ c }) =>
                `${c.flag}: ${c.skipped ?? c.provider?.getLastLoadError?.() ?? 'no record of the stack'}`
            )
            .join('; ') +
          ')';
        return undefined;
      }
      read.set(stackName, hit.c);
      current = hit.c;
      if (!announced.has(stackName)) {
        announced.add(stackName);
        getLogger().info(
          `Stack ${displayStackName(stackName)}: AWS Emulator copy read as deployed by ${hit.c.flag}.`
        );
      }
      return hit.record;
    },
    async buildCrossStackResolver(consumerRegion): Promise<CrossStackResolver | undefined> {
      return active()?.buildCrossStackResolver(consumerRegion);
    },
    async resolveDeployedFunctionEnv(id): Promise<Record<string, string> | undefined> {
      return active()?.resolveDeployedFunctionEnv?.(id);
    },
    async resolveLambdaExecutionRoleArn(id): Promise<string | undefined> {
      return active()?.resolveLambdaExecutionRoleArn?.(id);
    },
    async resolveAgentCoreRuntimeRoleArn(id): Promise<string | undefined> {
      return active()?.resolveAgentCoreRuntimeRoleArn?.(id);
    },
    async resolveTemplateSsmParameters(template): Promise<ResolvedSsmParameters> {
      const own = await active()?.resolveTemplateSsmParameters?.(template);
      return own ?? { values: {}, secureStringLogicalIds: [] };
    },
    getLastLoadError(): string | undefined {
      return missReason ?? current?.provider?.getLastLoadError?.();
    },
    dispose(): void {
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
  return provider;
}
