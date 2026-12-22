import { derivePartitionAndUrlSuffix } from './intrinsic-image.js';

export interface EcrRegistryHostForm {
  readonly labels: string;
  readonly fixedUrlSuffix?: string;
  /**
   * A region outside these partitions is refused: a fixed suffix would send its token into another
   * partition's DNS.
   */
  readonly partitions?: readonly string[];
}

const FIPS_AND_DUAL_STACK_PARTITIONS = ['aws', 'aws-us-gov'] as const;
export const ECR_REGISTRY_HOST_FORMS: readonly EcrRegistryHostForm[] = [
  { labels: 'dkr.ecr' },
  { labels: 'dkr.ecr-fips', partitions: FIPS_AND_DUAL_STACK_PARTITIONS },
  {
    labels: 'dkr-ecr',
    fixedUrlSuffix: 'on.aws',
    partitions: FIPS_AND_DUAL_STACK_PARTITIONS,
  },
  {
    labels: 'dkr-ecr-fips',
    fixedUrlSuffix: 'on.aws',
    partitions: FIPS_AND_DUAL_STACK_PARTITIONS,
  },
];

const ECR_HOST_FORM_BY_LABELS = new Map(ECR_REGISTRY_HOST_FORMS.map((f) => [f.labels, f]));

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ECR_URI_HOST_REGEX = new RegExp(
  `^(\\d{12})\\.(${[...ECR_REGISTRY_HOST_FORMS]
    .sort((a, b) => b.labels.length - a.labels.length)
    .map((f) => escapeRegExp(f.labels))
    .join('|')})\\.([^./]+)\\.([^/]+)/`,
  'i'
);

/** Test the RAW capture before case folding: `toLowerCase` folds U+212A (Kelvin) to ASCII `k`. */
const CANONICAL_REGION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/**
 * The `eusc` arm is broad to match `PARTITION_TABLE`; non-region labels like `s3` must be refused
 * or they become login targets.
 */
const REGION_SHAPE =
  /^(?:(?:us|eu|ap|sa|ca|me|af|il|mx)-[a-z0-9]+-[0-9]+|cn-[a-z0-9]+-[0-9]+|us-gov-[a-z0-9]+-[0-9]+|us-iso-[a-z0-9]+-[0-9]+|us-isob-[a-z0-9]+-[0-9]+|eu-isoe-[a-z0-9]+-[0-9]+|us-isof-[a-z0-9]+-[0-9]+|eusc-[a-z]+-[a-z0-9]+-[0-9]+)$/;

const CANONICAL_URL_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

/** Lower-case only A-Z: full `toLowerCase` folds U+212A to `k`, defeating the charset guards. */
function foldAsciiUpperCase(value: string): string {
  return value.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

function isRegistryHostComponent(component: string): boolean {
  return component.includes('.') || component.includes(':') || component === 'localhost';
}

export function canonicalizeImageUriHost(imageUri: string): string {
  const slash = imageUri.indexOf('/');
  if (slash < 0) return imageUri;
  const host = imageUri.slice(0, slash);
  if (!isRegistryHostComponent(host)) return imageUri;
  return foldAsciiUpperCase(host) + imageUri.slice(slash);
}

export interface EcrRegistryHost {
  accountId: string;
  region: string;
  registryHost: string;
  form: EcrRegistryHostForm;
}

export function parseEcrRegistryHost(imageUri: string): EcrRegistryHost | undefined {
  const m = ECR_URI_HOST_REGEX.exec(imageUri);
  if (!m) return undefined;
  const [, accountId, rawLabels, rawRegion, rawSuffix] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (!CANONICAL_REGION_SEGMENT.test(rawRegion)) return undefined;
  if (!CANONICAL_URL_SUFFIX.test(rawSuffix)) return undefined;
  const form = ECR_HOST_FORM_BY_LABELS.get(foldAsciiUpperCase(rawLabels));
  if (!form) return undefined;
  const region = foldAsciiUpperCase(rawRegion);
  if (!REGION_SHAPE.test(region)) return undefined;
  const suffix = foldAsciiUpperCase(rawSuffix);
  const partition = derivePartitionAndUrlSuffix(region);
  if (form.partitions && !form.partitions.includes(partition.partition)) return undefined;
  const expectedSuffix = form.fixedUrlSuffix ?? partition.urlSuffix;
  if (suffix !== expectedSuffix) return undefined;
  return {
    accountId,
    region,
    registryHost: `${accountId}.${form.labels}.${region}.${suffix}`,
    form,
  };
}
