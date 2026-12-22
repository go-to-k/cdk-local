/**
 * Single rule for secret `Fn::GetAtt` attributes; keep in sync with cdkd's
 * `isSensitiveAttributeName` / `isSecretValuedAttribute`.
 */
import { CREDENTIAL_GETATT_ATTRIBUTES } from './credential-attributes.generated.js';

const SECRET_ATTRIBUTE_NAME = /secret|password|credential/i;
const NON_SECRET_ATTRIBUTE_SUFFIX = /(arn|id|name|url|alias|status)$/i;

export function isSecretAttributeName(attribute: string): boolean {
  return SECRET_ATTRIBUTE_NAME.test(attribute) && !NON_SECRET_ATTRIBUTE_SUFFIX.test(attribute);
}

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

export function isSecretCapableGetAtt(resourceType: unknown, attribute: string): boolean {
  return (
    isSecretAttributeName(attribute) ||
    isSecretValuedAttribute(resourceType, attribute) ||
    isCustomResourceType(resourceType) ||
    (resourceType === 'AWS::CloudFormation::Stack' && attribute.startsWith('Outputs.'))
  );
}

export function isCustomResourceType(resourceType: unknown): boolean {
  return (
    typeof resourceType === 'string' &&
    (resourceType.startsWith('Custom::') || resourceType === 'AWS::CloudFormation::CustomResource')
  );
}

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
      // A `Fn::Sub` binding wins over a same-named attribute read (as in `state-resolver.ts`);
      // walk only referenced bindings.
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
