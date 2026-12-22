import { getEmbedConfig } from './embed-config.js';
import type {
  CrossStackResolver,
  CrossStackSecretVerdict,
  JudgedCrossStackValue,
  SubstitutionContext,
} from './state-resolver.js';

/** cdkd-shaped state records this in place of a `NoEcho` value. */
const SECRET_MASK = '***';

export interface CrossStackJudgement {
  verdict: CrossStackSecretVerdict;
  detail?: string | undefined;
}

export interface CrossStackSecretCheck {
  resolveImportJudged(exportName: string): Promise<JudgedCrossStackValue>;
  resolveGetStackOutputJudged(
    producerStack: string,
    producerRegion: string,
    outputName: string
  ): Promise<JudgedCrossStackValue>;
}

export function crossStackSecretCheckOf(
  resolver: CrossStackResolver | undefined
): CrossStackSecretCheck | undefined {
  if (
    resolver === undefined ||
    typeof resolver.resolveImportJudged !== 'function' ||
    typeof resolver.resolveGetStackOutputJudged !== 'function'
  ) {
    return undefined;
  }
  // Call as methods of `resolver`, which may read `this`.
  const r = resolver as CrossStackResolver & CrossStackSecretCheck;
  return {
    resolveImportJudged: (exportName) => r.resolveImportJudged(exportName),
    resolveGetStackOutputJudged: (stack, region, output) =>
      r.resolveGetStackOutputJudged(stack, region, output),
  };
}

export function strongerJudgement(
  a: CrossStackJudgement | undefined,
  b: CrossStackJudgement | undefined
): CrossStackJudgement | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (b.verdict === 'secret' && a.verdict !== 'secret') return b;
  return a;
}

/** A verdict unknown to this version (from a newer host) must fail closed as `unreadable`. */
export function judgementOf(judged: JudgedCrossStackValue): CrossStackJudgement | undefined {
  const { verdict, detail } = judged;
  if (verdict === undefined) return undefined;
  if (verdict === 'secret') return { verdict };
  const known = verdict === 'unreadable' || verdict === 'stale' ? verdict : 'unreadable';
  return typeof detail === 'string' ? { verdict: known, detail } : { verdict: known };
}

function judgedClause(judgement: CrossStackJudgement): string {
  const bin = getEmbedConfig().binaryName;
  if (judgement.verdict === 'secret') return 'holding a secret of the producer stack';
  if (judgement.verdict === 'stale') {
    return `the producer stack no longer exports, so ${bin} could not check it for secrets`;
  }
  return judgement.detail !== undefined
    ? `${bin} could not check for secrets (${judgement.detail})`
    : `whose producer stack ${bin} could not read to check it for secrets`;
}

export function crossStackSecretArgvReason(judgement: CrossStackJudgement): string {
  return (
    `resolved a cross-stack value ${judgedClause(judgement)}, which ` +
    `${getEmbedConfig().binaryName} will not put on the docker run command line; ` +
    'pass the value through Environment instead'
  );
}

export function crossStackSecretValueFromReason(judgement: CrossStackJudgement): string {
  if (judgement.verdict === 'secret') {
    return (
      'ValueFrom resolved a cross-stack value holding a secret of the producer stack, ' +
      'rather than naming a Secrets Manager secret or an SSM parameter'
    );
  }
  return `ValueFrom resolved a cross-stack value ${judgedClause(judgement)}`;
}

export interface ResolvedSeen {
  masked: boolean;
  producerSecret: CrossStackJudgement | undefined;
}

export function watchResolved(
  context: SubstitutionContext,
  secrets: CrossStackSecretCheck | undefined
): { context: SubstitutionContext; seen: ResolvedSeen } {
  const seen: ResolvedSeen = { masked: false, producerSecret: undefined };
  const inner = context.crossStackResolver;
  if (!inner) return { context, seen };
  const watch = (judged: JudgedCrossStackValue): string | undefined => {
    const { value } = judged;
    if (value === undefined) return value;
    if (value === SECRET_MASK) seen.masked = true;
    seen.producerSecret = strongerJudgement(seen.producerSecret, judgementOf(judged));
    return value;
  };
  const resolver: CrossStackResolver = secrets
    ? {
        resolveImport: async (exportName) => watch(await secrets.resolveImportJudged(exportName)),
        resolveGetStackOutput: async (stack, region, output) =>
          watch(await secrets.resolveGetStackOutputJudged(stack, region, output)),
      }
    : {
        resolveImport: async (exportName) =>
          watch({ value: await inner.resolveImport(exportName) }),
        resolveGetStackOutput: async (stack, region, output) =>
          watch({ value: await inner.resolveGetStackOutput(stack, region, output) }),
      };
  return { context: { ...context, crossStackResolver: resolver }, seen };
}
