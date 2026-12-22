import type { AssetManifestArtifact } from '@aws-cdk/cloud-assembly-api';
import type { Toolkit } from '@aws-cdk/toolkit-lib';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { NestedStackOrigin } from './nested-stacks.js';

/** Keep toolkit-lib imports dynamic: they are slow and every entry point reaches this module. */
async function loadSynthDeps() {
  const [toolkitLib, { CdklIoHost }, { AssetManifestArtifact }] = await Promise.all([
    import('@aws-cdk/toolkit-lib'),
    import('./cdkl-io-host.js'),
    import('@aws-cdk/cloud-assembly-api'),
  ]);
  return { ...toolkitLib, CdklIoHost, AssetManifestArtifact };
}

export interface StackInfo {
  stackName: string;

  displayName: string;

  artifactId: string;

  template: CloudFormationTemplate;

  assetManifestPath?: string | undefined;

  /**
   * The app's outdir, bounding asset paths (a Stage's assets sit outside its manifest dir). Library
   * hosts must set it: the fallback bound is the manifest dir, which the assembly controls.
   */
  assetOutdir?: string | undefined;

  dependencyNames: string[];

  region?: string | undefined;

  account?: string | undefined;

  terminationProtection?: boolean | undefined;

  nestedTemplates?: Record<string, string> | undefined;

  nestedStack?: NestedStackOrigin | undefined;
}

export interface AssemblyReadOptions {
  outdir?: string;
  env?: Record<string, string | undefined>;
  /**
   * `env.AWS_PROFILE` reaches only the CDK app subprocess; toolkit-lib context lookups need
   * `profile`.
   */
  profile?: string;
  region?: string;
  workingDirectory?: string;
  context?: Record<string, string>;
}

export class AssemblyReader {
  async read(cdkAppCommand: string, options: AssemblyReadOptions = {}): Promise<StackInfo[]> {
    const { Toolkit, CdkAppMultiContext, BaseCredentials, CdklIoHost, AssetManifestArtifact } =
      await loadSynthDeps();
    const toolkit = new Toolkit({
      ioHost: new CdklIoHost(),
      sdkConfig: {
        baseCredentials: BaseCredentials.awsCliCompatible({
          ...(options.profile !== undefined && { profile: options.profile }),
          ...(options.region !== undefined && { defaultRegion: options.region }),
        }),
      },
    });
    const hasContextOverrides =
      options.context !== undefined && Object.keys(options.context).length > 0;
    const source = await toolkit.fromCdkApp(cdkAppCommand, {
      ...(options.outdir !== undefined && { outdir: options.outdir }),
      ...(options.env !== undefined && { env: options.env }),
      ...(options.workingDirectory !== undefined && {
        workingDirectory: options.workingDirectory,
      }),
      ...(hasContextOverrides && {
        contextStore: new CdkAppMultiContext(
          options.workingDirectory ?? process.cwd(),
          options.context
        ),
      }),
    });
    const cached = await toolkit.synth(source);
    try {
      return collectStacks(cached.cloudAssembly, AssetManifestArtifact);
    } finally {
      await cached.dispose();
    }
  }

  /** `failOnMissingContext: false` matches CDK CLI behavior for `--app cdk.out`. */
  async readFromDirectory(assemblyDir: string): Promise<StackInfo[]> {
    const { Toolkit, CdklIoHost, AssetManifestArtifact } = await loadSynthDeps();
    const toolkit = new Toolkit({ ioHost: new CdklIoHost() });
    const source = await toolkit.fromAssemblyDirectory(assemblyDir, {
      failOnMissingContext: false,
    });
    const cached = await toolkit.synth(source);
    try {
      return collectStacks(cached.cloudAssembly, AssetManifestArtifact);
    } finally {
      await cached.dispose();
    }
  }
}

/** Derive assembly types from toolkit-lib: it pins its own, incompatible cloud-assembly-api copy. */
type SynthesizedAssembly = Awaited<ReturnType<Toolkit['synth']>>['cloudAssembly'];
type SynthesizedStackArtifact = SynthesizedAssembly['stacksRecursively'][number];

/** Use `stacksRecursively`: `stacks` omits `cdk.Stage` stacks. */
function collectStacks(
  assembly: SynthesizedAssembly,
  assetManifestClass: typeof AssetManifestArtifact
): StackInfo[] {
  return assembly.stacksRecursively.map((stack) =>
    mapStackArtifact(stack, assembly.directory, assetManifestClass)
  );
}

function mapStackArtifact(
  stack: SynthesizedStackArtifact,
  assetOutdir: string,
  assetManifestClass: typeof AssetManifestArtifact
): StackInfo {
  const info: StackInfo = {
    stackName: stack.stackName,
    // Not `displayName`: cx-api appends ` (stackName)` to it when the names differ.
    displayName: stack.hierarchicalId,
    artifactId: stack.id,
    template: stack.template as CloudFormationTemplate,
    dependencyNames: stack.dependencies.map((d) => d.id),
    assetOutdir,
  };
  if (stack.environment.region) {
    info.region = stack.environment.region;
  }
  if (stack.environment.account) {
    info.account = stack.environment.account;
  }
  if (stack.terminationProtection !== undefined) {
    info.terminationProtection = stack.terminationProtection;
  }
  // Not `instanceof`: toolkit-lib may use a different cloud-assembly-api copy.
  const assetManifest = stack.dependencies.find((d): boolean =>
    assetManifestClass.isAssetManifestArtifact(d)
  ) as unknown as AssetManifestArtifact | undefined;
  if (assetManifest) {
    info.assetManifestPath = assetManifest.file;
  }
  return info;
}
