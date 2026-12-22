export type LambdaArnResolveOutcome =
  | {
      kind: 'resolved';
      logicalId: string;
      streaming?: boolean;
    }
  | { kind: 'unsupported'; detail: string };

const INVOKE_ARN_MARKER = ':lambda:path/2015-03-31/functions/';

const STREAMING_INVOKE_ARN_MARKER = ':lambda:path/2021-11-15/functions/';

export function invokeArnMarkerKind(text: string): 'buffered' | 'streaming' | undefined {
  if (text.includes(STREAMING_INVOKE_ARN_MARKER)) return 'streaming';
  if (text.includes(INVOKE_ARN_MARKER)) return 'buffered';
  return undefined;
}

export function resolveLambdaArnIntrinsic(value: unknown): LambdaArnResolveOutcome {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unsupported', detail: 'expected an object intrinsic' };
  }

  const obj = value as Record<string, unknown>;

  if ('Ref' in obj && typeof obj['Ref'] === 'string') {
    return { kind: 'resolved', logicalId: obj['Ref'] };
  }

  if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && arg.length === 2 && typeof arg[0] === 'string' && arg[1] === 'Arn') {
      return { kind: 'resolved', logicalId: arg[0] };
    }
    return { kind: 'unsupported', detail: "Fn::GetAtt must be [<LambdaLogicalId>, 'Arn']" };
  }

  if ('Fn::Join' in obj) {
    const join = obj['Fn::Join'];
    if (Array.isArray(join) && join.length === 2 && Array.isArray(join[1])) {
      const parts = join[1] as unknown[];
      const literalParts = parts.filter((p): p is string => typeof p === 'string').join('');
      const markerKind = invokeArnMarkerKind(literalParts);
      if (markerKind !== undefined) {
        for (const p of parts) {
          if (p && typeof p === 'object' && !Array.isArray(p)) {
            const inner = p as Record<string, unknown>;
            const arg = inner['Fn::GetAtt'];
            if (
              Array.isArray(arg) &&
              arg.length === 2 &&
              typeof arg[0] === 'string' &&
              arg[1] === 'Arn'
            ) {
              return withStreaming({ kind: 'resolved', logicalId: arg[0] }, markerKind);
            }
          }
        }
        return {
          kind: 'unsupported',
          detail:
            "Fn::Join invoke-ARN wrapper does not contain a { Fn::GetAtt: [<LambdaLogicalId>, 'Arn'] } element",
        };
      }
    }
    return { kind: 'unsupported', detail: 'Fn::Join does not look like an invoke-ARN wrapper' };
  }

  if ('Fn::Sub' in obj) {
    return resolveFnSubInvokeArn(obj['Fn::Sub']);
  }

  return {
    kind: 'unsupported',
    detail:
      "expected { Ref: <LambdaLogicalId> }, { 'Fn::GetAtt': [<LambdaLogicalId>, 'Arn'] }, the REST v1 invoke-ARN Fn::Join wrapper, or the Fn::Sub invoke-ARN wrapper",
  };
}

function resolveFnSubInvokeArn(arg: unknown): LambdaArnResolveOutcome {
  let template: string | undefined;
  let varMap: Record<string, unknown> | undefined;

  if (typeof arg === 'string') {
    template = arg;
  } else if (Array.isArray(arg) && arg.length === 2 && typeof arg[0] === 'string') {
    template = arg[0];
    if (arg[1] && typeof arg[1] === 'object' && !Array.isArray(arg[1])) {
      varMap = arg[1] as Record<string, unknown>;
    } else {
      return {
        kind: 'unsupported',
        detail: 'Fn::Sub second argument must be a { varName: intrinsic } map',
      };
    }
  } else {
    return {
      kind: 'unsupported',
      detail:
        'Fn::Sub must be either a template string or [template, { var: intrinsic }] (got non-canonical arg)',
    };
  }

  const markerKind = invokeArnMarkerKind(template);
  if (markerKind === undefined) {
    return {
      kind: 'unsupported',
      detail: 'Fn::Sub template does not look like an invoke-ARN wrapper',
    };
  }

  const placeholderRe = /\$\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(template)) !== null) {
    const key = match[1]!;

    if (key.startsWith('AWS::')) continue;

    const dot = key.indexOf('.');
    if (dot > 0 && dot < key.length - 1) {
      const logicalId = key.slice(0, dot);
      const attr = key.slice(dot + 1);
      if (attr === 'Arn') {
        return withStreaming({ kind: 'resolved', logicalId }, markerKind);
      }
      continue;
    }

    if (varMap && key in varMap) {
      const v = varMap[key];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const inner = v as Record<string, unknown>;
        const getAtt = inner['Fn::GetAtt'];
        if (
          Array.isArray(getAtt) &&
          getAtt.length === 2 &&
          typeof getAtt[0] === 'string' &&
          getAtt[1] === 'Arn'
        ) {
          return withStreaming({ kind: 'resolved', logicalId: getAtt[0] }, markerKind);
        }
      }
      continue;
    }
  }

  return {
    kind: 'unsupported',
    detail:
      "Fn::Sub invoke-ARN template did not contain a recognizable ${LogicalId.Arn} placeholder or matching var-map entry with Fn::GetAtt: [..., 'Arn']",
  };
}

function withStreaming(
  outcome: { kind: 'resolved'; logicalId: string },
  markerKind: 'buffered' | 'streaming'
): LambdaArnResolveOutcome {
  return markerKind === 'streaming' ? { ...outcome, streaming: true } : outcome;
}
