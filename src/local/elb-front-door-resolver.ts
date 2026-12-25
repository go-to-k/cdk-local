import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import type { AlbHttpHeaderCondition, AlbQueryStringCondition } from './alb-path-matcher.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from './embed-config.js';
import { jwtPlaceholderIssuer, userPoolArnFromState } from './authorizer-resolver.js';
import { substituteAgainstState, type SubstitutionContext } from './state-resolver.js';

const ALB_TYPE = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';
const LISTENER_RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const TARGET_GROUP_TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const SERVICE_TYPE = 'AWS::ECS::Service';
const LAMBDA_FUNCTION_TYPE = 'AWS::Lambda::Function';

export type FrontDoorForwardTarget = FrontDoorEcsTarget | FrontDoorLambdaTarget;

export interface FrontDoorEcsTarget {
  kind: 'ecs';
  serviceLogicalId: string;
  targetContainerName: string;
  targetContainerPort: number;
  targetGroupLogicalId: string;
  /** Weight 0 means never routed (ALB semantics). */
  weight: number;
}

export interface FrontDoorLambdaTarget {
  kind: 'lambda';
  lambdaLogicalId: string;
  targetGroupLogicalId: string;
  multiValueHeaders: boolean;
  weight: number;
}

export interface FrontDoorRedirectAction {
  kind: 'redirect';
  statusCode: 301 | 302;
  protocol?: string;
  host?: string;
  port?: string;
  path?: string;
  query?: string;
}

export interface FrontDoorFixedResponseAction {
  kind: 'fixed-response';
  statusCode: number;
  contentType?: string;
  messageBody?: string;
}

export interface FrontDoorForwardAction {
  kind: 'forward';
  targets: FrontDoorForwardTarget[];
}

export interface FrontDoorAuthGuard {
  kind: 'authenticate-cognito' | 'authenticate-oidc';
  issuer: string;
  audience?: string;
  region?: string;
  userPoolId?: string;
  sessionCookieName: string;
  label: string;
  pending?: FrontDoorAuthGuardPending;
}

export interface FrontDoorAuthGuardPending {
  stackName: string;
  siteLogicalId: string;
  location: string;
  primary: unknown;
  audience: unknown;
}

export type ResolvedListenerAction =
  | FrontDoorForwardAction
  | FrontDoorRedirectAction
  | FrontDoorFixedResponseAction;

export interface ResolvedListenerRule {
  priority: number;
  pathPatterns: string[];
  hostPatterns: string[];
  httpHeaderConditions: AlbHttpHeaderCondition[];
  httpRequestMethods: string[];
  queryStringConditions: AlbQueryStringCondition[];
  sourceIpCidrs: string[];
  action: ResolvedListenerAction;
  authGuard?: FrontDoorAuthGuard;
}

export interface ResolvedListenerFrontDoor {
  listenerPort: number;
  listenerProtocol: 'HTTP' | 'HTTPS';
  listenerLogicalId: string;
  defaultAction?: ResolvedListenerAction;
  defaultAuthGuard?: FrontDoorAuthGuard;
  rules: ResolvedListenerRule[];
}

export interface AlbFrontDoorResolution {
  listeners: ResolvedListenerFrontDoor[];
  warnings: string[];
}

/**
 * A host serving the result must first run resolveFrontDoorAuthGuardIntrinsics, else pending
 * guards never verify the Bearer token.
 */
export function resolveAlbFrontDoor(
  stack: StackInfo,
  albLogicalId: string
): AlbFrontDoorResolution {
  const warnings: string[] = [];
  const resources = stack.template.Resources ?? {};
  const stackName = stack.stackName;

  const tgToService = indexTargetGroupToService(resources);
  const { byListener: rulesByListener, widened, external } = indexRulesByListener(resources);
  const isOwnListener = (id: string): boolean =>
    refOf(
      (resources[id]?.Properties as Record<string, unknown> | undefined)?.['LoadBalancerArn']
    ) === albLogicalId;
  for (const { ruleLogicalId, listenerLogicalIds } of widened) {
    const own = listenerLogicalIds.filter(isOwnListener);
    if (own.length === 0) continue;
    warnings.push(
      `Listener rule ${displayIdent(ruleLogicalId)} has a ListenerArn that is not a bare Ref to an ` +
        'in-stack listener (for example an Fn::If or Fn::Sub) and carries (or may carry) an ' +
        'authenticate-* action, so it is evaluated on every listener of ' +
        `${displayIdent(albLogicalId)} the expression references (${own.map((id) => displayIdent(id, { listMember: true })).join(', ')}) ` +
        '(fail closed): its requests cannot reach an unguarded rule or listener default on ' +
        'whichever listener it belongs to.'
    );
  }
  for (const ruleLogicalId of external) {
    warnings.push(
      `Listener rule ${displayIdent(ruleLogicalId)} carries (or may carry) an authenticate-* action ` +
        'but its ListenerArn references no in-stack listener (a literal ARN, an Fn::ImportValue or ' +
        'a Ref to a parameter: a listener of another stack), so it is not served on ' +
        `${displayIdent(albLogicalId)}.`
    );
  }
  const rulesForListener = (
    listenerLogicalId: string
  ): Array<{ ruleLogicalId: string; ruleProps: Record<string, unknown> }> =>
    rulesByListener.get(listenerLogicalId) ?? [];

  const listeners: ResolvedListenerFrontDoor[] = [];

  for (const [listenerLogicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== LISTENER_TYPE) continue;
    const props = (resource.Properties ?? {}) as Record<string, unknown>;
    if (refOf(props['LoadBalancerArn']) !== albLogicalId) continue;

    const port = parsePort(props['Port']);
    if (port === undefined) continue;
    const protocol = typeof props['Protocol'] === 'string' ? props['Protocol'] : 'HTTP';
    if (protocol !== 'HTTP' && protocol !== 'HTTPS') {
      warnings.push(
        `Listener ${displayIdent(listenerLogicalId)} on port ${port} uses protocol ${displayIdent(protocol)}; the local ` +
          'ALB front-door supports HTTP and HTTPS listeners only (TLS / NLB-style listeners are ' +
          'not served). Skipping it.'
      );
      continue;
    }
    if (
      protocol === 'HTTPS' &&
      Array.isArray(props['Certificates']) &&
      props['Certificates'].length > 0
    ) {
      warnings.push(
        `Listener ${displayIdent(listenerLogicalId)} on port ${port} declares ACM Certificates which are not ` +
          'retrievable locally. The front-door terminates TLS with --tls-cert/--tls-key or an ' +
          'auto-generated self-signed cert.'
      );
    }
    const mtls = props['MutualAuthentication'];
    if (mtls !== undefined && mtls !== null) {
      const mode =
        typeof mtls === 'object' && !Array.isArray(mtls)
          ? (mtls as Record<string, unknown>)['Mode']
          : undefined;
      if (mode !== 'off') {
        warnings.push(
          `Listener ${displayIdent(listenerLogicalId)} on port ${port} declares MutualAuthentication` +
            `${typeof mode === 'string' ? ` (Mode ${displayIdent(mode)})` : ''}, which the local ` +
            'front-door does not enforce: every route on this listener is served without a client ' +
            'certificate check.'
        );
      }
    }

    const defaultLabel = `Listener ${displayIdent(listenerLogicalId)} (port ${port}) default action`;
    const defaultOutcome = resolveAction(
      props['DefaultActions'],
      resources,
      tgToService,
      stackName,
      listenerLogicalId,
      defaultLabel,
      warnings
    );
    let defaultResolved: ResolvedActionOutcome | undefined;
    if (defaultOutcome && 'deny' in defaultOutcome) {
      warnings.push(
        `${defaultLabel} ${defaultOutcome.deny.warning}, so the default action is not served ` +
          'locally (fail closed): a request no rule matches is refused.'
      );
    } else {
      defaultResolved = defaultOutcome;
    }

    // Fail closed: a rule that may carry an authenticate-* guard is never skipped, or its requests
    // fall through to unguarded lower rules or the default.
    const rules: ResolvedListenerRule[] = [];
    for (const { ruleLogicalId, ruleProps } of rulesForListener(listenerLogicalId)) {
      const literalPriority = parsePriority(ruleProps['Priority']);
      const guarded = actionsMayCarryGuard(ruleProps['Actions']);
      const priority =
        literalPriority ??
        widenIfGuarded(guarded, UNPLACEABLE_GUARDED_PRIORITY, Number.MAX_SAFE_INTEGER);
      const ruleLabel =
        literalPriority === undefined
          ? `Listener rule ${displayIdent(ruleLogicalId)} (Priority not a literal number)`
          : `Listener rule ${displayIdent(ruleLogicalId)} (priority ${priority})`;
      if (literalPriority === undefined && guarded) {
        warnings.push(
          `${ruleLabel} carries (or may carry) an authenticate-* action, so it is ` +
            'evaluated before every other rule on the listener (fail closed): placing it first can ' +
            'only guard or deny more requests locally, never let a lower-priority rule serve its ' +
            'requests unguarded.'
        );
      }

      const parsed = parseRuleConditions(
        ruleProps['Conditions'],
        albLogicalId,
        ruleLabel,
        warnings,
        guarded
      );
      const { undetermined, ...parsedConditions } = parsed;
      const evaluable = hasAnyCondition(parsedConditions);
      const settledConditions =
        undetermined || !evaluable
          ? widenIfGuarded(guarded, parsedConditions, SKIP_RULE)
          : parsedConditions;
      if (settledConditions === SKIP_RULE) continue;
      const conditions: ParsedRuleConditions = settledConditions;
      const conditionsUndetermined = undetermined || !evaluable;
      if (undetermined) {
        warnings.push(
          `${ruleLabel} carries (or may carry) an authenticate-* action, so ` +
            'instead of being skipped it is kept at its priority as a local 503 deny (fail closed) ' +
            (evaluable
              ? 'over its remaining supported conditions'
              : 'over every request that reaches its priority (no supported condition is left)') +
            '. Dropping the unsupported condition only widens what it denies, and its requests ' +
            'cannot fall through to a lower-priority rule or the listener default.'
        );
      } else if (!evaluable) {
        warnings.push(
          `${ruleLabel} carries (or may carry) an authenticate-* action but has no condition ` +
            'cdk-local can route on (no Conditions, an empty list, or only empty / non-object ' +
            'entries), so instead of being skipped it is kept at its priority as a local 503 deny ' +
            'over every request that reaches it (fail closed): its requests cannot fall through ' +
            'to a lower-priority rule or the listener default.'
        );
      }

      const ruleLabelAction = `${ruleLabel} action`;
      const ruleResolved = conditionsUndetermined
        ? {
            deny: {
              warning: '',
              body: undetermined
                ? 'the rule has an authenticate-* guard on a condition cdk-local cannot evaluate'
                : 'the rule has an authenticate-* guard but no condition cdk-local can route on',
            },
          }
        : resolveAction(
            ruleProps['Actions'],
            resources,
            tgToService,
            stackName,
            ruleLogicalId,
            ruleLabelAction,
            warnings
          );
      const settledAction =
        ruleResolved ??
        widenIfGuarded(
          guarded,
          {
            deny: {
              warning: 'has no locally servable action',
              body: 'its action cannot be served',
            },
          },
          SKIP_RULE
        );
      if (settledAction === SKIP_RULE) continue;
      if ('deny' in settledAction) {
        if (!conditionsUndetermined) {
          warnings.push(
            `${ruleLabelAction} ${settledAction.deny.warning}, so the rule is kept at its priority ` +
              'as a local 503 deny (fail closed): its requests are refused rather than falling ' +
              'through to a lower-priority rule or the listener default.'
          );
        }
        rules.push({ priority, ...conditions, action: denyAction(settledAction.deny.body) });
      } else {
        rules.push({
          priority,
          ...conditions,
          action: settledAction.action,
          ...(settledAction.authGuard ? { authGuard: settledAction.authGuard } : {}),
        });
      }
    }

    if (!defaultResolved && rules.length === 0) {
      continue;
    }

    listeners.push({
      listenerPort: port,
      listenerProtocol: protocol,
      listenerLogicalId,
      ...(defaultResolved ? { defaultAction: defaultResolved.action } : {}),
      ...(defaultResolved?.authGuard ? { defaultAuthGuard: defaultResolved.authGuard } : {}),
      rules,
    });
  }

  return { listeners, warnings };
}

export function isApplicationLoadBalancer(resource: TemplateResource): boolean {
  if (resource.Type !== ALB_TYPE) return false;
  const type = (resource.Properties as Record<string, unknown> | undefined)?.['Type'];
  return type === undefined || type === 'application';
}

interface BackingServiceRef {
  serviceLogicalId: string;
  containerName: string;
  containerPort: number;
}

function resolveAction(
  actions: unknown,
  resources: Record<string, TemplateResource>,
  tgToService: Map<string, BackingServiceRef>,
  stackName: string,
  siteLogicalId: string,
  label: string,
  warnings: string[]
): ResolvedActionOutcome | { deny: ActionDeny } | undefined {
  if (actions === undefined || actions === null) return undefined;
  if (!Array.isArray(actions)) {
    return {
      deny: {
        warning:
          'is not a literal array (for example an Fn::If choosing between two action lists). It ' +
          'may carry an authenticate-* guard',
        body: 'its Actions value is not a literal array, so its authenticate-* guard cannot be determined',
      },
    };
  }

  // A non-literal Type may stand for an authenticate-* action; skipping just that entry could
  // serve the terminal action unguarded.
  if (actions.some(hasNonLiteralType)) {
    return {
      deny: {
        warning:
          'has an action whose Type is not a literal string (for example an Fn::If, or a whole ' +
          'action wrapped in an intrinsic). It may be an authenticate-* guard',
        body: 'an action Type is not a literal string, so its authenticate-* guard cannot be determined',
      },
    };
  }

  let authGuard: FrontDoorAuthGuard | undefined;
  let sawAuthenticate = false;
  // ALB runs authenticate-* before the terminal action whatever the array position, so read the
  // guard first.
  for (const action of actions) {
    if (!action || typeof action !== 'object') continue;
    const a = action as Record<string, unknown>;
    const type = a['Type'];
    if (type === 'authenticate-cognito' || type === 'authenticate-oidc') {
      sawAuthenticate = true;
      authGuard = parseAuthenticateAction(a, type, stackName, siteLogicalId, label, warnings);
    }
  }
  for (const action of actions) {
    if (!action || typeof action !== 'object') continue;
    const a = action as Record<string, unknown>;
    const type = a['Type'];
    if (type === 'authenticate-cognito' || type === 'authenticate-oidc') continue;
    let terminal: ResolvedListenerAction | undefined;
    if (type === 'forward') {
      terminal = resolveForwardAction(a, resources, tgToService, stackName, label, warnings);
    } else if (type === 'redirect') {
      terminal = resolveRedirectAction(a, label, warnings);
    } else if (type === 'fixed-response') {
      terminal = resolveFixedResponseAction(a);
    } else if (typeof type === 'string') {
      warnings.push(
        `${label} uses an unsupported action type ${displayIdent(type)}. The local ALB front-door supports ` +
          'forward / redirect / fixed-response actions only. Skipping it.'
      );
    }
    if (terminal) {
      return authGuard ? { action: terminal, authGuard } : { action: terminal };
    }
  }

  if (sawAuthenticate) {
    return {
      deny: {
        warning: 'is an authenticate-* action with no local-servable terminal action',
        body: 'its authenticate-* action has no locally servable terminal action',
      },
    };
  }
  return undefined;
}

type ResolvedActionOutcome = { action: ResolvedListenerAction; authGuard?: FrontDoorAuthGuard };

interface ActionDeny {
  warning: string;
  body: string;
}

function hasNonLiteralType(action: unknown): boolean {
  return (
    action !== null &&
    typeof action === 'object' &&
    typeof (action as Record<string, unknown>)['Type'] !== 'string'
  );
}

function actionsMayCarryGuard(actions: unknown): boolean {
  if (!Array.isArray(actions)) return actions !== undefined && actions !== null;
  return actions.some((action) => {
    if (hasNonLiteralType(action)) return true;
    if (!action || typeof action !== 'object') return false;
    const type = (action as Record<string, unknown>)['Type'];
    return type === 'authenticate-cognito' || type === 'authenticate-oidc';
  });
}

function denyAction(reason: string): FrontDoorFixedResponseAction {
  return {
    kind: 'fixed-response',
    statusCode: 503,
    contentType: 'text/plain',
    messageBody: `cdk-local: this ALB listener rule is denied locally because ${reason}.\n`,
  };
}

function resolveForwardAction(
  action: Record<string, unknown>,
  resources: Record<string, TemplateResource>,
  tgToService: Map<string, BackingServiceRef>,
  stackName: string,
  label: string,
  warnings: string[]
): FrontDoorForwardAction | undefined {
  const refs = collectForwardTargetGroupRefs(action);
  if (refs.length === 0) {
    if (hasUnresolvableForward(action)) {
      warnings.push(
        `${label} forwards to a non-Ref TargetGroupArn (literal / cross-stack / imported); the ` +
          'local front-door only supports in-stack target groups. Skipping it.'
      );
    }
    return undefined;
  }

  const targets: FrontDoorForwardTarget[] = [];
  for (const { tgRef, weight } of refs) {
    const tg = resources[tgRef];
    if (!tg || tg.Type !== TARGET_GROUP_TYPE) {
      warnings.push(
        `${label} forwards to target group ${displayIdent(tgRef)}, but no ${TARGET_GROUP_TYPE} with that ` +
          `logical id exists in ${displayStackName(stackName)}. Skipping that target group.`
      );
      continue;
    }
    const tgProps = (tg.Properties as Record<string, unknown> | undefined) ?? {};
    const tgType = tgProps['TargetType'];
    if (tgType === 'lambda') {
      const lambdaTarget = resolveLambdaForwardTarget(
        tgProps,
        tgRef,
        resources,
        stackName,
        label,
        warnings
      );
      if (lambdaTarget) targets.push({ ...lambdaTarget, weight });
      continue;
    }
    const backing = tgToService.get(tgRef);
    if (!backing) {
      warnings.push(
        `${label} forwards to target group ${displayIdent(tgRef)}, which is not referenced by any ` +
          `${SERVICE_TYPE}.LoadBalancers[] in ${displayStackName(stackName)}; cdk-local has no ECS service to front ` +
          'behind it. Skipping that target group.'
      );
      continue;
    }
    targets.push({
      kind: 'ecs',
      serviceLogicalId: backing.serviceLogicalId,
      targetContainerName: backing.containerName,
      targetContainerPort: backing.containerPort,
      targetGroupLogicalId: tgRef,
      weight,
    });
  }

  if (targets.length === 0) return undefined;
  return { kind: 'forward', targets };
}

function resolveLambdaForwardTarget(
  tgProps: Record<string, unknown>,
  tgRef: string,
  resources: Record<string, TemplateResource>,
  stackName: string,
  label: string,
  warnings: string[]
): Omit<FrontDoorLambdaTarget, 'weight'> | undefined {
  const lambdaLogicalId = resolveLambdaTargetLogicalId(tgProps['Targets']);
  if (!lambdaLogicalId) {
    warnings.push(
      `${label} forwards to a Lambda target group ${displayIdent(tgRef)}, but its Targets[].Id is not an ` +
        'in-stack { "Fn::GetAtt": [<FnLogicalId>, "Arn"] } reference; the local ALB front-door ' +
        'supports an in-stack Lambda target only (literal / imported ARNs deferred). Skipping that target group.'
    );
    return undefined;
  }
  const lambda = resources[lambdaLogicalId];
  if (!lambda || lambda.Type !== LAMBDA_FUNCTION_TYPE) {
    warnings.push(
      `${label} forwards to Lambda target group ${displayIdent(tgRef)}, whose target resolves to ` +
        `${displayIdent(lambdaLogicalId)}, but no ${LAMBDA_FUNCTION_TYPE} with that logical id exists in ` +
        `${displayStackName(stackName)}. Skipping that target group.`
    );
    return undefined;
  }
  return {
    kind: 'lambda',
    lambdaLogicalId,
    targetGroupLogicalId: tgRef,
    multiValueHeaders: readMultiValueHeadersAttribute(tgProps['TargetGroupAttributes']),
  };
}

function resolveRedirectAction(
  action: Record<string, unknown>,
  label: string,
  warnings: string[]
): FrontDoorRedirectAction | undefined {
  const cfg = action['RedirectConfig'];
  if (!cfg || typeof cfg !== 'object') {
    warnings.push(`${label} is a redirect with no RedirectConfig; skipping it.`);
    return undefined;
  }
  const c = cfg as Record<string, unknown>;
  const statusCode = parseRedirectStatusCode(c['StatusCode']);
  const out: FrontDoorRedirectAction = { kind: 'redirect', statusCode };
  if (typeof c['Protocol'] === 'string') out.protocol = c['Protocol'];
  if (typeof c['Host'] === 'string') out.host = c['Host'];
  if (typeof c['Port'] === 'string') out.port = c['Port'];
  if (typeof c['Path'] === 'string') out.path = c['Path'];
  if (typeof c['Query'] === 'string') out.query = c['Query'];
  return out;
}

function resolveFixedResponseAction(
  action: Record<string, unknown>
): FrontDoorFixedResponseAction | undefined {
  const cfg = action['FixedResponseConfig'];
  const c = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>) : {};
  const statusCode = parseFixedResponseStatusCode(c['StatusCode']);
  const out: FrontDoorFixedResponseAction = { kind: 'fixed-response', statusCode };
  if (typeof c['ContentType'] === 'string') out.contentType = c['ContentType'];
  if (typeof c['MessageBody'] === 'string') out.messageBody = c['MessageBody'];
  return out;
}

function resolveLambdaTargetLogicalId(targets: unknown): string | undefined {
  if (!Array.isArray(targets) || targets.length === 0) return undefined;
  const first = targets[0];
  if (!first || typeof first !== 'object') return undefined;
  const id = (first as Record<string, unknown>)['Id'];
  if (!id || typeof id !== 'object' || Array.isArray(id)) return undefined;
  const idObj = id as Record<string, unknown>;
  const getAtt = idObj['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string' && getAtt[0].length > 0) {
    return getAtt[0];
  }
  const ref = idObj['Ref'];
  if (typeof ref === 'string' && ref.length > 0) return ref;
  return undefined;
}

function readMultiValueHeadersAttribute(attributes: unknown): boolean {
  if (!Array.isArray(attributes)) return false;
  for (const attr of attributes) {
    if (!attr || typeof attr !== 'object') continue;
    const a = attr as Record<string, unknown>;
    if (a['Key'] === 'lambda.multi_value_headers.enabled') {
      return String(a['Value']).toLowerCase() === 'true';
    }
  }
  return false;
}

function indexTargetGroupToService(
  resources: Record<string, TemplateResource>
): Map<string, BackingServiceRef> {
  const index = new Map<string, BackingServiceRef>();
  for (const [serviceLogicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== SERVICE_TYPE) continue;
    const lbs = (resource.Properties as Record<string, unknown> | undefined)?.['LoadBalancers'];
    if (!Array.isArray(lbs)) continue;
    for (const entry of lbs) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const tgRef = refOf(e['TargetGroupArn']);
      const containerName = typeof e['ContainerName'] === 'string' ? e['ContainerName'] : undefined;
      const containerPort = parseContainerPort(e['ContainerPort']);
      if (!tgRef || !containerName || containerPort === undefined) continue;
      if (!index.has(tgRef)) index.set(tgRef, { serviceLogicalId, containerName, containerPort });
    }
  }
  return index;
}

type IndexedRule = { ruleLogicalId: string; ruleProps: Record<string, unknown> };

function indexRulesByListener(resources: Record<string, TemplateResource>): {
  byListener: Map<string, IndexedRule[]>;
  widened: Array<{ ruleLogicalId: string; listenerLogicalIds: string[] }>;
  external: string[];
} {
  const byListener = new Map<string, IndexedRule[]>();
  const widened: Array<{ ruleLogicalId: string; listenerLogicalIds: string[] }> = [];
  const external: string[] = [];
  const add = (listenerLogicalId: string, entry: IndexedRule): void => {
    const list = byListener.get(listenerLogicalId) ?? [];
    list.push(entry);
    byListener.set(listenerLogicalId, list);
  };
  for (const [ruleLogicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== LISTENER_RULE_TYPE) continue;
    const ruleProps = (resource.Properties ?? {}) as Record<string, unknown>;
    const entry = { ruleLogicalId, ruleProps };
    const listenerArn = ruleProps['ListenerArn'];
    const ref = refOf(listenerArn);
    if (ref !== undefined && resources[ref]?.Type === LISTENER_TYPE) {
      add(ref, entry);
      continue;
    }
    const candidates = inStackListenerRefsIn(listenerArn, resources);
    const guarded = actionsMayCarryGuard(ruleProps['Actions']);
    if (candidates.length === 0) {
      if (guarded) external.push(ruleLogicalId);
      continue;
    }
    const settled = widenIfGuarded(guarded, candidates, SKIP_RULE);
    if (settled === SKIP_RULE) continue;
    for (const listenerLogicalId of settled) add(listenerLogicalId, entry);
    widened.push({ ruleLogicalId, listenerLogicalIds: settled });
  }
  return { byListener, widened, external };
}

function inStackListenerRefsIn(
  expr: unknown,
  resources: Record<string, TemplateResource>
): string[] {
  const found = new Set<string>();
  const consider = (id: unknown): void => {
    if (typeof id === 'string' && resources[id]?.Type === LISTENER_TYPE) found.add(id);
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'Ref') consider(value);
      else if (key === 'Fn::GetAtt') {
        consider(
          Array.isArray(value)
            ? value[0]
            : typeof value === 'string'
              ? value.split('.')[0]
              : undefined
        );
      } else if (key === 'Fn::Sub') {
        const template = Array.isArray(value) ? value[0] : value;
        if (typeof template === 'string') {
          for (const m of template.matchAll(/\$\{([^!}][^}]*)\}/g)) consider(m[1]!.split('.')[0]);
        }
      }
      walk(value);
    }
  };
  walk(expr);
  return [...found].sort();
}

const SKIP_RULE: unique symbol = Symbol('skip-rule');

/** Route every undetermined rule dimension through here so a guarded rule is never dropped. */
function widenIfGuarded<W, U>(guarded: boolean, widest: W, unguarded: U): W | U {
  return guarded ? widest : unguarded;
}

function hasAnyCondition(c: ParsedRuleConditions): boolean {
  return (
    c.pathPatterns.length > 0 ||
    c.hostPatterns.length > 0 ||
    c.httpHeaderConditions.length > 0 ||
    c.httpRequestMethods.length > 0 ||
    c.queryStringConditions.length > 0 ||
    c.sourceIpCidrs.length > 0
  );
}

interface ParsedRuleConditions {
  pathPatterns: string[];
  hostPatterns: string[];
  httpHeaderConditions: AlbHttpHeaderCondition[];
  httpRequestMethods: string[];
  queryStringConditions: AlbQueryStringCondition[];
  sourceIpCidrs: string[];
}

/**
 * ALB ANDs condition fields, so silently dropping any condition would route requests it should
 * not.
 */
function parseRuleConditions(
  conditions: unknown,
  albLogicalId: string,
  ruleLabel: string,
  warnings: string[],
  guarded: boolean
): ParsedRuleConditions & { undetermined?: true } {
  const out: ParsedRuleConditions = {
    pathPatterns: [],
    hostPatterns: [],
    httpHeaderConditions: [],
    httpRequestMethods: [],
    queryStringConditions: [],
    sourceIpCidrs: [],
  };
  const tail = guarded ? 'the rule is kept as a local 503 deny instead' : 'skipping the rule';
  if (conditions === undefined || conditions === null) return out;
  if (!Array.isArray(conditions)) {
    warnings.push(
      `${ruleLabel} has a Conditions value that is not a literal array (for example an Fn::If); ` +
        `${tail}.`
    );
    return { ...out, undetermined: true };
  }
  const failedFields = new Set<string>();
  const fail = (field: string, message: string): boolean => {
    warnings.push(message);
    failedFields.add(field);
    return !guarded;
  };
  for (const cond of conditions) {
    if (!cond || typeof cond !== 'object') {
      if (guarded) {
        warnings.push(
          `${ruleLabel} has a Conditions entry that is not an object; it is ignored, which only ` +
            'widens the rule.'
        );
      }
      continue;
    }
    const c = cond as Record<string, unknown>;
    const field = typeof c['Field'] === 'string' ? c['Field'] : '(unknown)';
    if (field === 'path-pattern') {
      const values = conditionValues(c, 'PathPatternConfig');
      if (!values) {
        if (fail(field, unresolvableConditionWarning(ruleLabel, field, tail)))
          return { ...out, undetermined: true };
        continue;
      }
      out.pathPatterns.push(...values);
    } else if (field === 'host-header') {
      const values = hostHeaderConditionValues(c, albLogicalId);
      if (!values) {
        if (fail(field, unresolvableConditionWarning(ruleLabel, field, tail)))
          return { ...out, undetermined: true };
        continue;
      }
      out.hostPatterns.push(...values);
    } else if (field === 'http-header') {
      const parsed = parseHttpHeaderCondition(c);
      if (!parsed) {
        const message =
          `${ruleLabel} has an http-header condition with no HttpHeaderName / Values, or a value ` +
          `that is not a literal string; ${tail}.`;
        if (fail(field, message)) return { ...out, undetermined: true };
        continue;
      }
      out.httpHeaderConditions.push(parsed);
    } else if (field === 'http-request-method') {
      const values = conditionValues(c, 'HttpRequestMethodConfig');
      if (!values) {
        if (fail(field, unresolvableConditionWarning(ruleLabel, field, tail)))
          return { ...out, undetermined: true };
        continue;
      }
      out.httpRequestMethods.push(...values);
    } else if (field === 'query-string') {
      const qs = parseQueryStringConditionValues(c);
      if (!qs) {
        if (fail(field, unresolvableConditionWarning(ruleLabel, field, tail)))
          return { ...out, undetermined: true };
        continue;
      }
      const { parsed, hadEntries } = qs;
      if (hadEntries && parsed.length === 0) {
        const message =
          `${ruleLabel} query-string condition has no parseable { Key?, Value } entries; ` +
          `${tail}.`;
        if (fail(field, message)) return { ...out, undetermined: true };
        continue;
      }
      out.queryStringConditions.push(...parsed);
    } else if (field === 'source-ip') {
      const values = conditionValues(c, 'SourceIpConfig');
      if (!values) {
        if (fail(field, unresolvableConditionWarning(ruleLabel, field, tail)))
          return { ...out, undetermined: true };
        continue;
      }
      const invalid = values.filter((v) => !isValidCidr(v));
      if (invalid.length > 0) {
        const message =
          `${ruleLabel} source-ip condition has unparseable CIDR(s): ${invalid.join(', ')}. ` +
          `The local ALB front-door requires valid IPv4 / IPv6 CIDRs; ${tail}.`;
        if (fail(field, message)) return { ...out, undetermined: true };
        continue;
      }
      out.sourceIpCidrs.push(...values);
    } else {
      const message =
        `${ruleLabel} uses unsupported condition field ${displayIdent(field)}. ` +
        `${tail.charAt(0).toUpperCase()}${tail.slice(1)}.`;
      if (fail(field, message)) return { ...out, undetermined: true };
    }
  }
  if (failedFields.size === 0) return out;
  // Drop each failed field whole: a partially kept field could narrow its OR-set, under-denying.
  if (failedFields.has('path-pattern')) out.pathPatterns = [];
  if (failedFields.has('host-header')) out.hostPatterns = [];
  if (failedFields.has('http-header')) out.httpHeaderConditions = [];
  if (failedFields.has('http-request-method')) out.httpRequestMethods = [];
  if (failedFields.has('query-string')) out.queryStringConditions = [];
  if (failedFields.has('source-ip')) out.sourceIpCidrs = [];
  return { ...out, undetermined: true };
}

function parseHttpHeaderCondition(
  cond: Record<string, unknown>
): AlbHttpHeaderCondition | undefined {
  const cfg = cond['HttpHeaderConfig'];
  if (!cfg || typeof cfg !== 'object') return undefined;
  const c = cfg as Record<string, unknown>;
  const name = c['HttpHeaderName'];
  if (typeof name !== 'string' || name.length === 0) return undefined;
  const values = Array.isArray(c['Values']) ? (c['Values'] as unknown[]) : [];
  if (values.length === 0 || !values.every((v): v is string => typeof v === 'string')) {
    return undefined;
  }
  return { name, values };
}

function parseQueryStringConditionValues(cond: Record<string, unknown>):
  | {
      parsed: AlbQueryStringCondition[];
      hadEntries: boolean;
    }
  | undefined {
  const rawValues = rawConditionValues(cond, 'QueryStringConfig');
  if (!rawValues) return undefined;
  const parsed: AlbQueryStringCondition[] = [];
  for (const v of rawValues) {
    if (typeof v === 'string') {
      parsed.push({ value: v });
    } else if (v && typeof v === 'object') {
      const e = v as Record<string, unknown>;
      if (isIntrinsic(e)) return undefined;
      const value = e['Value'];
      const key = e['Key'];
      // Dropping an intrinsic Key would match the Value under any key, widening the rule.
      if ((value && typeof value === 'object') || (key && typeof key === 'object')) {
        return undefined;
      }
      if (typeof value !== 'string' || (key !== undefined && typeof key !== 'string')) continue;
      parsed.push(key !== undefined ? { key, value } : { value });
    }
  }
  return { parsed, hadEntries: rawValues.length > 0 };
}

function isIntrinsic(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).some((k) => k === 'Ref' || k.startsWith('Fn::'));
}

function isValidCidr(value: string): boolean {
  const slash = value.indexOf('/');
  if (slash === -1) return false;
  const addr = value.slice(0, slash);
  const prefix = value.slice(slash + 1);
  if (!/^\d+$/.test(prefix)) return false;
  const prefixLen = parseInt(prefix, 10);
  if (addr.includes('.') && !addr.includes(':')) {
    const parts = addr.split('.');
    if (parts.length !== 4) return false;
    if (!parts.every((p) => /^\d+$/.test(p) && parseInt(p, 10) <= 255)) return false;
    return prefixLen >= 0 && prefixLen <= 32;
  }
  if (addr.includes(':')) {
    return prefixLen >= 0 && prefixLen <= 128;
  }
  return false;
}

/** undefined for a non-literal list: reading it as empty would drop the constraint. */
function rawConditionValues(
  cond: Record<string, unknown>,
  configKey: string
): unknown[] | undefined {
  const cfg = cond[configKey];
  if (cfg !== undefined) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return undefined;
    const c = cfg as Record<string, unknown>;
    if (isIntrinsic(c)) return undefined;
    if (Array.isArray(c['Values'])) return c['Values'] as unknown[];
    if (c['Values'] !== undefined) return undefined;
  }
  if (Array.isArray(cond['Values'])) return cond['Values'] as unknown[];
  return cond['Values'] === undefined ? [] : undefined;
}

function conditionValues(cond: Record<string, unknown>, configKey: string): string[] | undefined {
  const raw = rawConditionValues(cond, configKey);
  return raw?.every((v): v is string => typeof v === 'string') ? raw : undefined;
}

function hostHeaderConditionValues(
  cond: Record<string, unknown>,
  albLogicalId: string
): string[] | undefined {
  const raw = rawConditionValues(cond, 'HostHeaderConfig');
  if (!raw) return undefined;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === 'string') out.push(v);
    else if (isOwnDnsNameGetAtt(v, albLogicalId)) out.push('*');
    else return undefined;
  }
  return out;
}

function isOwnDnsNameGetAtt(raw: unknown, albLogicalId: string): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const getAtt = (raw as Record<string, unknown>)['Fn::GetAtt'];
  const parts = typeof getAtt === 'string' ? getAtt.split('.') : getAtt;
  return (
    Array.isArray(parts) &&
    parts.length === 2 &&
    parts[0] === albLogicalId &&
    parts[1] === 'DNSName'
  );
}

function unresolvableConditionWarning(ruleLabel: string, field: string, tail: string): string {
  return (
    `${ruleLabel} has a ${field} condition value that is not a literal string (an intrinsic ` +
    'such as Ref / Fn::GetAtt / Fn::Join / Fn::ImportValue that cannot be resolved locally); ' +
    `${tail}.`
  );
}

function collectForwardTargetGroupRefs(
  action: Record<string, unknown>
): Array<{ tgRef: string; weight: number }> {
  const out: Array<{ tgRef: string; weight: number }> = [];
  const direct = refOf(action['TargetGroupArn']);
  if (direct) out.push({ tgRef: direct, weight: 1 });
  const forwardConfig = action['ForwardConfig'];
  if (forwardConfig && typeof forwardConfig === 'object') {
    const groups = (forwardConfig as Record<string, unknown>)['TargetGroups'];
    if (Array.isArray(groups)) {
      for (const g of groups) {
        if (!g || typeof g !== 'object') continue;
        const gObj = g as Record<string, unknown>;
        const ref = refOf(gObj['TargetGroupArn']);
        if (ref) out.push({ tgRef: ref, weight: parseWeight(gObj['Weight']) });
      }
    }
  }
  return out;
}

function hasUnresolvableForward(action: Record<string, unknown>): boolean {
  if (action['TargetGroupArn'] !== undefined && refOf(action['TargetGroupArn']) === undefined) {
    return true;
  }
  const forwardConfig = action['ForwardConfig'];
  if (forwardConfig && typeof forwardConfig === 'object') {
    const groups = (forwardConfig as Record<string, unknown>)['TargetGroups'];
    if (Array.isArray(groups)) {
      for (const g of groups) {
        if (!g || typeof g !== 'object') continue;
        const arn = (g as Record<string, unknown>)['TargetGroupArn'];
        if (arn !== undefined && refOf(arn) === undefined) return true;
      }
    }
  }
  return false;
}

function refOf(raw: unknown): string | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const ref = (raw as Record<string, unknown>)['Ref'];
    if (typeof ref === 'string' && ref.length > 0) return ref;
  }
  return undefined;
}

function parsePort(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    if (n >= 1 && n <= 65535) return n;
  }
  return undefined;
}

function parseContainerPort(raw: unknown): number | undefined {
  return parsePort(raw);
}

function parseWeight(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 0 ? 0 : raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return parseInt(raw, 10);
  return 1;
}

function parseRedirectStatusCode(raw: unknown): 301 | 302 {
  if (raw === 'HTTP_301' || raw === '301' || raw === 301) return 301;
  return 302;
}

function parseFixedResponseStatusCode(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return parseInt(raw, 10);
  return 200;
}

function parsePriority(raw: unknown): number | undefined {
  let n: number | undefined;
  if (typeof raw === 'number' && Number.isInteger(raw)) n = raw;
  else if (typeof raw === 'string' && /^\d+$/.test(raw)) n = parseInt(raw, 10);
  return n !== undefined && n >= 1 && n <= 50000 ? n : undefined;
}

const UNPLACEABLE_GUARDED_PRIORITY = 0;

const DEFAULT_ALB_SESSION_COOKIE = 'AWSELBAuthSessionCookie';

/**
 * Keep the region charset strict: it is spliced into the JWKS host, so a crafted value must not
 * redirect that fetch.
 */
const COGNITO_USERPOOL_ARN = /^arn:[^:]+:cognito-idp:([a-z0-9-]+):[^:]+:userpool\/([^/]+)$/;

type GuardKind = FrontDoorAuthGuard['kind'];

type FieldResult =
  | { value: string }
  | { reason: string; intrinsic: boolean; stateSourceActive?: boolean };

export type AuthGuardStateContext = SubstitutionContext | { loadError: string } | undefined;

function fieldNames(kind: GuardKind): { primary: string; audience: string; config: string } {
  return kind === 'authenticate-cognito'
    ? { primary: 'UserPoolArn', audience: 'UserPoolClientId', config: 'AuthenticateCognitoConfig' }
    : { primary: 'Issuer', audience: 'ClientId', config: 'AuthenticateOidcConfig' };
}

function isIntrinsicValue(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function literalField(raw: unknown): FieldResult {
  if (typeof raw === 'string') {
    return raw === '' ? { reason: 'it is an empty string', intrinsic: false } : { value: raw };
  }
  return { reason: 'it is missing or not a string', intrinsic: false };
}

/**
 * Names a nonexistent pool so the JWKS fetch fails into pass-through: no Bearer token gets 401,
 * any Bearer token is admitted (warned).
 */
function placeholderGuard(
  kind: GuardKind,
  siteLogicalId: string,
  sessionCookieName: string,
  pending?: FrontDoorAuthGuardPending
): FrontDoorAuthGuard {
  // The id lands in the JWKS URL path; keep it URL-safe.
  const issuer = jwtPlaceholderIssuer(siteLogicalId.replace(/[^A-Za-z0-9]/g, ''));
  return {
    kind,
    issuer,
    region: 'us-east-1',
    userPoolId: issuer.slice(issuer.lastIndexOf('/') + 1),
    sessionCookieName,
    label: `${kind} (unresolved)`,
    ...(pending && { pending }),
  };
}

/** http:// is deliberately accepted for local test IdPs, although deployed ALB requires https://. */
function isUsableOidcIssuer(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' || url.protocol === 'http:';
}

function materializeGuard(
  kind: GuardKind,
  primary: FieldResult,
  audience: FieldResult,
  sessionCookieName: string,
  siteLogicalId: string,
  location: string,
  warn: (field: string, message: string) => void
): FrontDoorAuthGuard {
  const names = fieldNames(kind);
  const cli = `${getEmbedConfig().cliName} start-alb`;
  const unguardedTail =
    'The route still requires a Bearer token, but does not verify it (JWKS pass-through admits any token).';
  const restartTail = `Restart ${cli} after deploying: --watch does not rebuild the front-door.`;
  const intrinsicHint =
    'Deploy the stack and pass --from-cfn-stack (or another state source) for real verification, ' +
    `or --no-verify-auth to disable the guard. ${restartTail}`;
  const activeSourceHint =
    'Check that the stack is deployed and its state source can read it, ' +
    `or pass --no-verify-auth to disable the guard. ${restartTail}`;
  const literalHint = 'Fix the template value, or pass --no-verify-auth to disable the guard.';

  const unresolved = (
    reason: string,
    intrinsic: boolean,
    stateSourceActive = false
  ): FrontDoorAuthGuard => {
    const hint = !intrinsic ? literalHint : stateSourceActive ? activeSourceHint : intrinsicHint;
    warn(
      names.primary,
      `${location}: ${kind} ${names.primary} ${intrinsic ? `is an intrinsic ${cli} could not resolve` : 'is unusable'} ` +
        `(${reason}). ${unguardedTail} ${hint}`
    );
    return placeholderGuard(kind, siteLogicalId, sessionCookieName);
  };

  if (!('value' in primary)) {
    return unresolved(primary.reason, primary.intrinsic, primary.stateSourceActive);
  }

  let base: Pick<FrontDoorAuthGuard, 'issuer' | 'region' | 'userPoolId' | 'label'>;
  if (kind === 'authenticate-cognito') {
    const match = COGNITO_USERPOOL_ARN.exec(primary.value);
    if (!match) {
      return unresolved(
        `${displayUntrustedValue(primary.value)} is not in the expected ` +
          'arn:...:cognito-idp:<region>:<account>:userpool/<pool-id> shape',
        false
      );
    }
    const region = match[1]!;
    const userPoolId = match[2]!;
    base = {
      issuer: `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`,
      region,
      userPoolId,
      label: `authenticate-cognito (UserPool=${userPoolId})`,
    };
  } else {
    if (!isUsableOidcIssuer(primary.value)) {
      return unresolved(
        `${displayUntrustedValue(primary.value)} is not an http:// or https:// URL`,
        false
      );
    }
    base = {
      issuer: primary.value.replace(/\/+$/, ''),
      label: `authenticate-oidc (Issuer=${primary.value})`,
    };
  }

  if (!('value' in audience)) {
    warn(
      names.audience,
      `${location}: ${kind} ${names.audience} could not be resolved (${audience.reason}), so the token ` +
        'audience is not checked (signature, issuer and expiry still are).' +
        (audience.intrinsic && !audience.stateSourceActive
          ? ' Pass --from-cfn-stack (or another state source) to check it.'
          : '')
    );
  }
  return {
    kind,
    issuer: base.issuer,
    ...('value' in audience && { audience: audience.value }),
    ...(base.region !== undefined && { region: base.region }),
    ...(base.userPoolId !== undefined && { userPoolId: base.userPoolId }),
    sessionCookieName,
    label: base.label,
  };
}

function parseAuthenticateAction(
  action: Record<string, unknown>,
  type: GuardKind,
  stackName: string,
  siteLogicalId: string,
  label: string,
  warnings: string[]
): FrontDoorAuthGuard {
  const names = fieldNames(type);
  const cfg = action[names.config];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    warnings.push(
      `${label}: ${type} is missing ${names.config}. The route still requires a Bearer token, but does not ` +
        'verify it (JWKS pass-through admits any token). Fix the template, or pass --no-verify-auth to disable the guard.'
    );
    return placeholderGuard(type, siteLogicalId, DEFAULT_ALB_SESSION_COOKIE);
  }
  const c = cfg as Record<string, unknown>;
  const sessionCookieName =
    typeof c['SessionCookieName'] === 'string' && c['SessionCookieName'] !== ''
      ? c['SessionCookieName']
      : DEFAULT_ALB_SESSION_COOKIE;
  const rawPrimary = c[names.primary];
  const rawAudience = c[names.audience];
  if (isIntrinsicValue(rawPrimary) || isIntrinsicValue(rawAudience)) {
    return placeholderGuard(type, siteLogicalId, sessionCookieName, {
      stackName,
      siteLogicalId,
      location: label,
      primary: rawPrimary,
      audience: rawAudience,
    });
  }
  return materializeGuard(
    type,
    literalField(rawPrimary),
    literalField(rawAudience),
    sessionCookieName,
    siteLogicalId,
    label,
    (_field, message) => warnings.push(message)
  );
}

function resolveField(
  raw: unknown,
  context: AuthGuardStateContext,
  isUserPoolArn: boolean
): FieldResult {
  if (!isIntrinsicValue(raw)) return literalField(raw);
  if (!context) return { reason: 'no state source is active', intrinsic: true };
  if ('loadError' in context) {
    return {
      reason: `the stack's deployed state did not load: ${context.loadError}`,
      intrinsic: true,
      stateSourceActive: true,
    };
  }
  if (isUserPoolArn) {
    const derived = userPoolArnFromState(raw, context);
    if (derived !== undefined) return { value: derived };
  }
  const result = substituteAgainstState(raw, context);
  if (result.kind === 'literal' && typeof result.value === 'string' && result.value !== '') {
    return { value: result.value };
  }
  return {
    reason: result.kind === 'unresolved' ? result.reason : 'it resolved to a non-string',
    intrinsic: true,
    stateSourceActive: true,
  };
}

function resolvePendingGuard(
  guard: FrontDoorAuthGuard,
  contextFor: (stackName: string) => AuthGuardStateContext,
  warnOnce: (key: string, message: string) => void
): FrontDoorAuthGuard {
  const pending = guard.pending;
  if (!pending) return guard;
  const context = contextFor(pending.stackName);
  return materializeGuard(
    guard.kind,
    resolveField(pending.primary, context, guard.kind === 'authenticate-cognito'),
    resolveField(pending.audience, context, false),
    guard.sessionCookieName,
    pending.siteLogicalId,
    `${displayStackName(pending.stackName)}: ${pending.location}`,
    (field, message) =>
      warnOnce(`${pending.stackName}\0${pending.siteLogicalId}\0${guard.kind}\0${field}`, message)
  );
}

export function resolveFrontDoorAuthGuardIntrinsics<
  L extends {
    defaultAuthGuard?: FrontDoorAuthGuard;
    rules: ReadonlyArray<{ authGuard?: FrontDoorAuthGuard }>;
  },
>(
  listeners: readonly L[],
  contextFor: (stackName: string) => AuthGuardStateContext,
  warned: Set<string> = new Set<string>()
): L[] {
  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    getLogger().warn(message);
  };
  return listeners.map((listener) => ({
    ...listener,
    ...(listener.defaultAuthGuard && {
      defaultAuthGuard: resolvePendingGuard(listener.defaultAuthGuard, contextFor, warnOnce),
    }),
    rules: listener.rules.map((rule) =>
      rule.authGuard
        ? { ...rule, authGuard: resolvePendingGuard(rule.authGuard, contextFor, warnOnce) }
        : rule
    ),
  }));
}

export function pendingAuthGuardStackNames(
  listeners: ReadonlyArray<{
    defaultAuthGuard?: FrontDoorAuthGuard;
    rules: ReadonlyArray<{ authGuard?: FrontDoorAuthGuard }>;
  }>
): string[] {
  const names = new Set<string>();
  for (const listener of listeners) {
    const guards = [listener.defaultAuthGuard, ...listener.rules.map((r) => r.authGuard)];
    for (const guard of guards) {
      if (guard?.pending) names.add(guard.pending.stackName);
    }
  }
  return [...names];
}

/** Startup warnings for the authenticate-* guards, whose session cookie is never validated. */
export function describeUnvalidatedSessionCookieGuards(
  listeners: ReadonlyArray<{
    defaultAuthGuard?: FrontDoorAuthGuard;
    rules: ReadonlyArray<{ authGuard?: FrontDoorAuthGuard }>;
  }>
): string[] {
  const guards = listeners.flatMap((l) => [
    ...(l.defaultAuthGuard ? [l.defaultAuthGuard] : []),
    ...l.rules.flatMap((r) => (r.authGuard ? [r.authGuard] : [])),
  ]);
  return [...new Set(guards.map((g) => g.label))].map((label) => {
    const g = guards.find((x) => x.label === label)!;
    return `${label}: ${g.kind} admits a request carrying a ${displayIdent(g.sessionCookieName)} session cookie without validating the cookie (the deployed ALB decrypts and checks it), and does not apply OnUnauthenticatedRequest: a request with neither a cookie nor a valid Bearer token gets 401.`;
  });
}
