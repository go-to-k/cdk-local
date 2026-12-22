export interface EmbedHostLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  setLevel(level: 'debug' | 'info' | 'warn' | 'error'): void;
  getLevel(): 'debug' | 'info' | 'warn' | 'error';
}

export interface CdkLocalEmbedConfig {
  cliName?: string;
  binaryName?: string;
  productName?: string;
  resourceNamePrefix?: string;
  awsBindMountPath?: string;
  envPrefix?: string;
  sigV4StrictByDefault?: boolean;
  sigV4OptFlag?: string;
  logger?: EmbedHostLogger;
  /**
   * In 'caller' mode the host must mirror --profile into AWS_PROFILE: several workload sites read
   * the profile only from the environment.
   */
  workloadIdentity?: 'role' | 'caller';
  /**
   * A host may opt in only if all its forwarders use loopbackForwarderPlan and it removes
   * AWS_ENDPOINT_URL_SQS for host-network containers.
   */
  awsEmulatorSqsSidecar?: boolean;
  deployCommand?: string;
}

export interface ResolvedEmbedConfig {
  cliName: string;
  binaryName: string;
  productName: string;
  resourceNamePrefix: string;
  awsBindMountPath: string;
  envPrefix: string;
  sigV4StrictByDefault: boolean;
  sigV4OptFlag: string;
  logger?: EmbedHostLogger;
  workloadIdentity: 'role' | 'caller';
  awsEmulatorSqsSidecar: boolean;
  deployCommand?: string;
}

const DEFAULTS: ResolvedEmbedConfig = {
  cliName: 'cdkl',
  binaryName: 'cdkl',
  productName: 'cdk-local',
  resourceNamePrefix: 'cdkl',
  awsBindMountPath: '/cdk-local-aws',
  envPrefix: 'CDKL',
  sigV4StrictByDefault: false,
  sigV4OptFlag: '--strict-sigv4',
  workloadIdentity: 'role',
  awsEmulatorSqsSidecar: true,
};

let current: ResolvedEmbedConfig = DEFAULTS;

export function setEmbedConfig(config?: CdkLocalEmbedConfig): void {
  current = {
    cliName: config?.cliName ?? DEFAULTS.cliName,
    binaryName: config?.binaryName ?? DEFAULTS.binaryName,
    productName: config?.productName ?? DEFAULTS.productName,
    resourceNamePrefix: config?.resourceNamePrefix ?? DEFAULTS.resourceNamePrefix,
    awsBindMountPath: config?.awsBindMountPath ?? DEFAULTS.awsBindMountPath,
    envPrefix: config?.envPrefix ?? DEFAULTS.envPrefix,
    sigV4StrictByDefault: config?.sigV4StrictByDefault ?? DEFAULTS.sigV4StrictByDefault,
    sigV4OptFlag: config?.sigV4OptFlag ?? DEFAULTS.sigV4OptFlag,
    workloadIdentity: config?.workloadIdentity === 'caller' ? 'caller' : 'role',
    awsEmulatorSqsSidecar:
      config === undefined ? DEFAULTS.awsEmulatorSqsSidecar : config.awsEmulatorSqsSidecar === true,
    ...(config?.logger !== undefined && { logger: config.logger }),
    ...(config?.deployCommand !== undefined &&
      config.deployCommand.trim() !== '' && { deployCommand: config.deployCommand.trim() }),
  };
}

export function getEmbedConfig(): ResolvedEmbedConfig {
  return current;
}

export function resetEmbedConfig(): void {
  current = DEFAULTS;
}
