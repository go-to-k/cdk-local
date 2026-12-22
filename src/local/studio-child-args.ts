export interface SharedChildConfig {
  app?: string;
  /**
   * Boot-synthesized assembly dir. A `--watch` serve must not use it, since it re-synths on
   * change.
   */
  assemblyDir?: string;
  profile?: string;
  region?: string;
  context?: Record<string, string>;
  fromCfnStack?: string | boolean;
  assumeRole?: string;
  awsEmulator?: string;
  caBundle?: string;
}

export interface BuildSharedChildArgsOptions {
  preferAssembly?: boolean;
  omitStateBindings?: boolean;
}

export function buildSharedChildArgs(
  config: SharedChildConfig,
  opts: BuildSharedChildArgsOptions = {}
): string[] {
  const args: string[] = [];
  const appValue = opts.preferAssembly && config.assemblyDir ? config.assemblyDir : config.app;
  if (appValue) args.push('--app', appValue);
  if (config.profile) args.push('--profile', config.profile);
  if (config.region) args.push('--region', config.region);
  for (const [k, v] of Object.entries(config.context ?? {})) {
    args.push('-c', `${k}=${v}`);
  }
  if (config.awsEmulator) args.push('--aws-emulator', config.awsEmulator);
  if (config.caBundle) args.push('--ca-bundle', config.caBundle);
  if (!opts.omitStateBindings) {
    if (config.fromCfnStack === true) {
      args.push('--from-cfn-stack');
    } else if (typeof config.fromCfnStack === 'string' && config.fromCfnStack !== '') {
      args.push('--from-cfn-stack', config.fromCfnStack);
    }
    if (typeof config.assumeRole === 'string' && config.assumeRole !== '') {
      args.push('--assume-role', config.assumeRole);
    }
  }
  return args;
}
