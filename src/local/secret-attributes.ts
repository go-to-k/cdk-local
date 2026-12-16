/**
 * Which `Fn::GetAtt` attributes are or hold a secret: the one rule behind the
 * ECS argv check of a same-stack read (`ecs-task-resolver.ts`'s
 * `secretAttributeRead`), the `--from-cfn-stack` deployed-env fill check
 * (`dynamic-reference-resolver.ts`'s `deployedFillMayBeSecret`), the nested
 * stack parameter check (`nested-stack-state.ts`) and the producer-secret
 * check of a cross-stack read (`cfn-producer-secrets.ts`), so they cannot
 * disagree.
 * The rule is cdkd's (`isSensitiveAttributeName` / `isSecretValuedAttribute`).
 */
import { CREDENTIAL_GETATT_ATTRIBUTES } from './credential-attributes.generated.js';

/**
 * Attribute names that look credential-bearing, minus the ones that name an
 * identifier of the secret rather than the secret (`SecretArn`, `SecretId`,
 * `SecretName`, ...).
 */
const SECRET_ATTRIBUTE_NAME = /secret|password|credential/i;
const NON_SECRET_ATTRIBUTE_SUFFIX = /(arn|id|name|url|alias|status)$/i;

/** Whether an attribute NAME (dotted, as `Fn::GetAtt` spells it) looks credential-bearing. */
export function isSecretAttributeName(attribute: string): boolean {
  return SECRET_ATTRIBUTE_NAME.test(attribute) && !NON_SECRET_ATTRIBUTE_SUFFIX.test(attribute);
}

/**
 * Whether `attribute` of `resourceType` records a secret VALUE, per cdkd's
 * reviewed table of every credential-valued `Fn::GetAtt` path in the service
 * spec (`credential-attributes.generated.ts`, go-to-k/cdk-local#1058): an
 * IVS `StreamKey`, an AppSync `ApiKey`, an IAM `SecretAccessKey`, ... — most
 * under a name {@link isSecretAttributeName} cannot see. A dotted `attribute`
 * matches a credential path, an attribute nested under one, or a container
 * holding one (its whole value is then the credential), as cdkd's
 * `isSecretValuedAttribute` does.
 */
export function isSecretValuedAttribute(resourceType: unknown, attribute: string): boolean {
  if (
    typeof resourceType !== 'string' ||
    !Object.hasOwn(CREDENTIAL_GETATT_ATTRIBUTES, resourceType)
  ) {
    return false;
  }
  return CREDENTIAL_GETATT_ATTRIBUTES[resourceType]!.some(
    (path) =>
      path === attribute || path.startsWith(`${attribute}.`) || attribute.startsWith(`${path}.`)
  );
}

/**
 * Whether a `Fn::GetAtt` of `attribute` on a resource of `resourceType` is or
 * may be a secret: its name looks credential-bearing, the type's attribute is
 * a credential, the resource is a custom resource, or it is a nested stack's
 * `Outputs.*` (which can pass a secret through). The one rule every reader
 * that keeps a value off the `docker run` argv applies.
 */
export function isSecretCapableGetAtt(resourceType: unknown, attribute: string): boolean {
  return (
    isSecretAttributeName(attribute) ||
    isSecretValuedAttribute(resourceType, attribute) ||
    isCustomResourceType(resourceType) ||
    (resourceType === 'AWS::CloudFormation::Stack' && attribute.startsWith('Outputs.'))
  );
}

/**
 * Whether `resourceType` is a custom resource, whose attributes can hold
 * anything a Lambda returned (an `AwsCustomResource` reading a SecureString).
 */
export function isCustomResourceType(resourceType: unknown): boolean {
  return (
    typeof resourceType === 'string' &&
    (resourceType.startsWith('Custom::') || resourceType === 'AWS::CloudFormation::CustomResource')
  );
}

/**
 * Every `[logicalId, attribute]` an intrinsic reads through `Fn::GetAtt`
 * (array or dotted-string form) or a `${LogicalId.Attribute}` placeholder of
 * `Fn::Sub`, at any depth.
 */
export function getAttReads(node: unknown, out: [string, string][] = []): [string, string][] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) getAttReads(item, out);
    return out;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::GetAtt') {
      if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string') {
        out.push([value[0], value[1]]);
      } else if (typeof value === 'string' && value.includes('.')) {
        const dot = value.indexOf('.');
        out.push([value.slice(0, dot), value.slice(dot + 1)]);
      }
    } else if (key === 'Fn::Sub') {
      const template = Array.isArray(value) ? value[0] : value;
      // A binding wins over a same-named attribute read, as substitution
      // resolves it (`state-resolver.ts`): `${Hook.Url}` bound to a literal
      // reads no attribute. Only a binding the template references is
      // substituted, so only those bound VALUES are walked.
      const bindings: unknown = Array.isArray(value) ? value[1] : undefined;
      const isMap = bindings !== null && typeof bindings === 'object' && !Array.isArray(bindings);
      const bound = (name: string): string | undefined =>
        isMap && Object.hasOwn(bindings, name)
          ? name
          : isMap && Object.hasOwn(bindings, name.trim())
            ? name.trim()
            : undefined;
      if (typeof template !== 'string') {
        getAttReads(value, out);
        continue;
      }
      const used = new Set<string>();
      for (const m of template.matchAll(/\$\{([^}!][^}]*)\}/g)) {
        const name = bound(m[1]!);
        if (name !== undefined) {
          used.add(name);
          continue;
        }
        const ref = m[1]!.trim();
        const dot = ref.indexOf('.');
        if (dot > 0 && !ref.startsWith('AWS::')) out.push([ref.slice(0, dot), ref.slice(dot + 1)]);
      }
      if (isMap) {
        for (const name of used) getAttReads((bindings as Record<string, unknown>)[name], out);
      } else if (bindings !== undefined) {
        getAttReads(bindings, out);
      }
      continue;
    }
    getAttReads(value, out);
  }
  return out;
}

/**
 * Whether `value` reads, through a literal `Fn::GetAtt` or `Fn::Sub`
 * placeholder, an attribute {@link isSecretCapableGetAtt} judges a secret,
 * typed by the state record `resources` holds for its logical id. The check
 * a state-backed substitution applies before it hands a resolved value to the
 * `docker run` argv, as cdkd's does.
 */
export function readsSecretCapableAttribute(
  value: unknown,
  resources: Readonly<Record<string, { resourceType?: unknown } | undefined>>
): boolean {
  for (const [logicalId, attribute] of getAttReads(value)) {
    const type = Object.hasOwn(resources, logicalId)
      ? resources[logicalId]?.resourceType
      : undefined;
    if (isSecretCapableGetAtt(type, attribute)) return true;
  }
  return false;
}

/**
 * Whether `value` reads, through a literal `Fn::GetAtt` or `Fn::Sub`
 * placeholder, an attribute that IS a credential — its name looks
 * credential-bearing or the type's attribute is in the credential table —
 * as opposed to one {@link isSecretCapableGetAtt} only suspects (any
 * custom-resource attribute, a nested stack output).
 */
export function readsCredentialAttribute(
  value: unknown,
  resources: Readonly<Record<string, { resourceType?: unknown } | undefined>>
): boolean {
  for (const [logicalId, attribute] of getAttReads(value)) {
    const type = Object.hasOwn(resources, logicalId)
      ? resources[logicalId]?.resourceType
      : undefined;
    if (isSecretAttributeName(attribute) || isSecretValuedAttribute(type, attribute)) return true;
  }
  return false;
}
