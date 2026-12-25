import { CdkLocalError } from './error-handler.js';
import { displayIdent } from './ident-display.js';

export class DockerImageReferenceError extends CdkLocalError {
  constructor(message: string) {
    super(message, 'DOCKER_IMAGE_REFERENCE');
    this.name = 'DockerImageReferenceError';
    Object.setPrototypeOf(this, DockerImageReferenceError.prototype);
  }
}

/** The reference grammar opens with an alphanumeric, or '[' for an IPv6 registry host. */
const IMAGE_OPERAND = /^[A-Za-z0-9[][^\s\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u;

export const IMAGE_OPERAND_RULE =
  "it must start with a letter or digit (or '[' for an IPv6 registry host) and contain no " +
  'whitespace or control characters, and docker would read a value starting with "-" as an option';

export function isDockerImageOperand(image: unknown): image is string {
  return typeof image === 'string' && IMAGE_OPERAND.test(image);
}

/** Every argv that places an image as a positional goes through this; `--` alone is not portable. */
export function dockerImageOperand(image: string, subject = 'A container'): string {
  if (!isDockerImageOperand(image)) {
    throw new DockerImageReferenceError(
      `${subject} has the image reference ${displayIdent(image)}, which is not a valid image ` +
        `reference: ${IMAGE_OPERAND_RULE}. Fix the image in the CDK app and re-synthesize, or ` +
        'correct the flag that supplied it.'
    );
  }
  return image;
}
