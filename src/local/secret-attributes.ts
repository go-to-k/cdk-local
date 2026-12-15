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
