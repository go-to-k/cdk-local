import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * go-to-k/cdk-local#1065: `start-service` refuses a service image nothing can
 * cover BEFORE the shared sidecar credentials, the shared network or the
 * front-door exist, and a `--watch` reload reports (rather than silently skips
 * or rebuilds) a re-synthesized image that cannot run.
 *
 * The boot is stopped at the shared-network step, so a call there means the
 * refusal came too late.
 */
const { createSharedSvcNetwork, runImageOverrideBuilds } = vi.hoisted(() => ({
  createSharedSvcNetwork: vi.fn(),
  runImageOverrideBuilds: vi.fn(),
}));

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/docker-runner.js')>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/ecs-network.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/ecs-network.js')>()),
  createSharedSvcNetwork,
}));
vi.mock('../../../src/local/image-override-engine.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/image-override-engine.js')>()),
  runImageOverrideBuilds,
}));
vi.mock('../../../src/local/workload-aws-wiring.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/workload-aws-wiring.js')>()),
  activateWorkloadAwsWiring: vi.fn(async () => undefined),
  getActiveWorkloadAwsWiring: vi.fn(() => undefined),
  resolveHostDefaultCredentials: vi.fn(async () => undefined),
}));
vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/role-arn.js')>()),
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

import {
  reloadAllServices,
  reloadImageRefusal,
  runEcsServiceEmulator,
  selectImageOverrides,
} from '../../../src/cli/commands/ecs-service-emulator.js';
import { serviceStrategy } from '../../../src/cli/commands/local-start-service.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import { resolveEcsServiceTarget } from '../../../src/local/ecs-service-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';

const PUBLIC = 'public.ecr.aws/docker/library/nginx:latest';
const UNPARSEABLE = { 'Fn::If': ['Cond', 'a', 'b'] };

function serviceStack(containers: Array<{ name: string; image: unknown; essential: boolean }>): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: {
        TD: {
          Type: 'AWS::ECS::TaskDefinition',
          Metadata: { 'aws:cdk:path': 'S/Web/TD/Resource' },
          Properties: {
            Family: 'web',
            NetworkMode: 'awsvpc',
            ContainerDefinitions: containers.map((c) => ({
              Name: c.name,
              Image: c.image,
              Essential: c.essential,
            })),
          },
        },
        Svc: {
          Type: 'AWS::ECS::Service',
          Metadata: { 'aws:cdk:path': 'S/Web/Service' },
          Properties: { TaskDefinition: { Ref: 'TD' }, DesiredCount: 1 },
        },
      },
    },
  } as unknown as StackInfo;
}

const options = (extra: Record<string, unknown> = {}): never =>
  ({
    output: 'cdk.out',
    verbose: false,
    cluster: 'cdkl',
    containerHost: '127.0.0.1',
    pull: true,
    maxTasks: 3,
    restartPolicy: 'on-failure',
    app: 'node app.js',
    interactiveOverrides: false,
    ...extra,
  }) as never;

async function boot(stack: StackInfo, opts: never): Promise<unknown> {
  const synthesizer = { synthesize: async () => ({ stacks: [stack] }) };
  return runEcsServiceEmulator(['S/Web'], opts, serviceStrategy(), undefined, synthesizer as never).then(
    () => undefined,
    (err: unknown) => err
  );
}

beforeEach(() => {
  createSharedSvcNetwork.mockReset();
  createSharedSvcNetwork.mockRejectedValue(new Error('boot stopped by the test'));
  runImageOverrideBuilds.mockReset();
  runImageOverrideBuilds.mockImplementation(
    async (overrides: Map<string, unknown>) =>
      new Map([...overrides.keys()].map((k) => [k, `cdkl-override-${k}:local`]))
  );
  vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('start-service refuses an uncoverable image before any shared resource (#1065)', () => {
  it('a sidecar image nothing can cover: refused, and the shared network is never created', async () => {
    const err = await boot(
      serviceStack([
        { name: 'app', image: PUBLIC, essential: true },
        { name: 'sidecar', image: UNPARSEABLE, essential: false },
      ]),
      options()
    );
    expect(String(err)).toMatch(/sidecar.* has an unparseable Image property/);
    expect(createSharedSvcNetwork).not.toHaveBeenCalled();
  });

  it('an uncovered unresolvable representative: refused before the shared network too', async () => {
    const err = await boot(serviceStack([{ name: 'app', image: UNPARSEABLE, essential: true }]), options());
    expect(String(err)).toMatch(/app.* has an unparseable Image property/);
    expect(createSharedSvcNetwork).not.toHaveBeenCalled();
  });

  it('a covered representative passes the preflight; the build waits for the shared network', async () => {
    const dir = (await import('node:fs')).mkdtempSync(
      (await import('node:path')).join((await import('node:os')).tmpdir(), 'cdkl-1065-')
    );
    const dockerfile = (await import('node:path')).join(dir, 'Dockerfile');
    (await import('node:fs')).writeFileSync(dockerfile, 'FROM scratch\n');
    try {
      const err = await boot(
        serviceStack([{ name: 'app', image: UNPARSEABLE, essential: true }]),
        options({ imageOverride: [`S/Web=${dockerfile}`] })
      );
      expect(String(err)).toMatch(/boot stopped by the test/);
      expect(createSharedSvcNetwork).toHaveBeenCalledTimes(1);
      // The build waits until after the shared network (and front-door), so a
      // network or host-port failure surfaces before any build budget.
      expect(runImageOverrideBuilds).not.toHaveBeenCalled();
    } finally {
      (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reloadImageRefusal (#1065)', () => {
  const task = (containers: Array<{ name: string; image: unknown; essential: boolean }>) => ({
    task: { containers: containers.map((c) => ({ ...c, environment: {}, secrets: [] })) },
  });
  const refusal = (service: unknown, overridden: boolean) =>
    reloadImageRefusal({
      target: 'S/Web',
      stacks: [],
      options: options(),
      extraStateProviders: undefined,
      logger: getLogger(),
      overridden,
      peek: (async () => (service === undefined ? { error: 'PEEK-FAILED' } : { service })) as never,
    });

  it('names the reason when a re-synthesized image cannot run', async () => {
    const svc = task([
      { name: 'app', image: { kind: 'unresolved', unresolvedReason: 'APP-REASON' }, essential: true },
    ]);
    expect((await refusal(svc, false)).refusal).toBe('APP-REASON');
  });

  it('lets an overridden representative through, but not its unresolvable sidecar', async () => {
    const svc = task([
      { name: 'app', image: { kind: 'unresolved', unresolvedReason: 'APP-REASON' }, essential: true },
      { name: 'side', image: { kind: 'unresolved', unresolvedReason: 'SIDE-REASON' }, essential: false },
    ]);
    expect((await refusal(svc, true)).refusal).toBe('SIDE-REASON');
    const ok = task([
      { name: 'app', image: { kind: 'unresolved', unresolvedReason: 'APP-REASON' }, essential: true },
    ]);
    expect((await refusal(ok, true)).refusal).toBeUndefined();
    expect((await refusal(ok, true)).service).toBe(ok);
  });

  it('refuses, naming the failure, when the re-synthesized service cannot be resolved', async () => {
    expect((await refusal(undefined, false)).refusal).toMatch(
      /re-synthesized service could not be resolved: PEEK-FAILED/
    );
  });
});

describe('reloadAllServices: an overridden service whose new sidecar cannot run (#1065)', () => {
  it('is reported and neither rebuilt nor rolled', async () => {
    const stack = serviceStack([
      { name: 'app', image: UNPARSEABLE, essential: true },
      { name: 'sidecar', image: UNPARSEABLE, essential: false },
    ]);
    const warn = vi.fn();
    const info = vi.fn();
    await reloadAllServices({
      perTarget: [{ boot: { target: 'S/Web' } as never, runState: {} as never }],
      synthesizer: { synthesize: async () => ({ stacks: [stack] }) } as never,
      synthOpts: {} as never,
      strategy: { resolveBoots: () => ({ boots: [{ target: 'S/Web' }], warnings: [] }) } as never,
      resolvedTargets: ['S/Web'],
      cloudMapIndexByStack: new Map(),
      options: options(),
      discovery: {} as never,
      skipPull: true,
      extraStateProviders: undefined,
      profileCredsFile: undefined,
      frontDoorByService: new Map(),
      changedPaths: ['/app/Dockerfile'],
      imageOverrideTags: new Map([['S/Web', 'cdkl-override-old:local']]),
      imageOverrideMap: new Map([['S/Web', { dockerfile: '/app/Dockerfile' }]]) as never,
      logger: { info, warn, error: vi.fn(), debug: vi.fn() } as never,
    });
    expect(runImageOverrideBuilds).not.toHaveBeenCalled();
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toMatch(/Reload of .*S\/Web.* refused; keeping the previous replica\(s\) serving\..*sidecar.* has an unparseable Image property/s);
  });
});

describe('reloadAllServices with a live controller (#1065)', () => {
  /** The controller of a service booted from `bootStack`. Its roll must not run. */
  const liveController = (bootStack: StackInfo) => {
    const service = resolveEcsServiceTarget('S/Web', [bootStack], undefined, {
      suppressLoadBalancerWarning: true,
    });
    return new Proxy(
      { service, runState: { replicas: [] } } as Record<string, unknown>,
      {
        get(t, k) {
          if (k in t || typeof k === 'symbol' || k === 'then') return t[k as string];
          throw new Error(`controller.${String(k)} was used: the roll ran`);
        },
      }
    );
  };
  const reload = (
    synthStack: StackInfo,
    controller: unknown,
    override: boolean,
    info: ReturnType<typeof vi.fn>,
    warn: ReturnType<typeof vi.fn>,
    error: ReturnType<typeof vi.fn> = vi.fn()
  ) =>
    reloadAllServices({
      perTarget: [{ boot: { target: 'S/Web' } as never, runState: {} as never, controller } as never],
      synthesizer: { synthesize: async () => ({ stacks: [synthStack] }) } as never,
      synthOpts: {} as never,
      strategy: { resolveBoots: () => ({ boots: [{ target: 'S/Web' }], warnings: [] }) } as never,
      resolvedTargets: ['S/Web'],
      cloudMapIndexByStack: new Map(),
      options: options(),
      discovery: {} as never,
      skipPull: true,
      extraStateProviders: undefined,
      profileCredsFile: undefined,
      frontDoorByService: new Map(),
      changedPaths: ['/app/src/index.js'],
      imageOverrideTags: override ? new Map([['S/Web', 'cdkl-override-old:local']]) : new Map(),
      imageOverrideMap: (override ? new Map([['S/Web', { dockerfile: '/app/Dockerfile' }]]) : new Map()) as never,
      logger: { info, warn, error, debug: vi.fn() } as never,
    });

  it('an overridden target refused on reload is neither rebuilt nor rolled', async () => {
    const warn = vi.fn();
    const info = vi.fn();
    const error = vi.fn();
    await reload(
      serviceStack([
        { name: 'app', image: UNPARSEABLE, essential: true },
        { name: 'sidecar', image: UNPARSEABLE, essential: false },
      ]),
      liveController(serviceStack([{ name: 'app', image: PUBLIC, essential: true }])),
      true,
      info,
      warn,
      error
    );
    // No roll was attempted: a roll would resolve the service and log a rejection.
    expect(error).not.toHaveBeenCalled();
    expect(runImageOverrideBuilds).not.toHaveBeenCalled();
    const warns = warn.mock.calls.map((c) => String(c[0]));
    expect(warns.filter((w) => /refused; keeping the previous replica/.test(w))).toHaveLength(1);
    // The roll never touched the controller.
    expect(warns.join('\n')).not.toMatch(/the roll ran/);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/Reload complete\./);
  });

  it('a pinned target whose re-synthesized sidecar cannot run is reported, not skipped as a no-op', async () => {
    const warn = vi.fn();
    const info = vi.fn();
    await reload(
      serviceStack([
        { name: 'app', image: PUBLIC, essential: true },
        { name: 'sidecar', image: UNPARSEABLE, essential: false },
      ]),
      liveController(serviceStack([{ name: 'app', image: PUBLIC, essential: true }])),
      false,
      info,
      warn
    );
    const warns = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warns).toMatch(/refused; keeping the previous replica\(s\) serving\..*sidecar.* has an unparseable Image property/s);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/\(no-op\)/);
  });
});

describe('state-source setup errors (#1065)', () => {
  it('boot: an invalid state-source flag is still reported, before the shared network', async () => {
    const err = await boot(
      serviceStack([{ name: 'app', image: PUBLIC, essential: true }]),
      options({ fromCfnStack: '' })
    );
    expect(String(err)).toMatch(/--from-cfn-stack requires a non-empty stack name/);
    expect(createSharedSvcNetwork).not.toHaveBeenCalled();
  });

  it('reload: the same setup error refuses the target instead of rolling it', async () => {
    const { refusal } = await reloadImageRefusal({
      target: 'S/Web',
      stacks: [serviceStack([{ name: 'app', image: PUBLIC, essential: true }])],
      options: options({ fromCfnStack: '' }),
      extraStateProviders: undefined,
      logger: getLogger(),
      overridden: false,
    });
    expect(refusal).toMatch(/could not be resolved: .*--from-cfn-stack requires a non-empty stack name/);
  });
});

describe('target setup errors stay fatal in the boot selection (#1065)', () => {
  it('a malformed target is reported, not swallowed by the peek', async () => {
    await expect(
      selectImageOverrides({
        perTarget: ['S:'],
        stacks: [serviceStack([{ name: 'app', image: PUBLIC, essential: true }])],
        options: options(),
        extraStateProviders: undefined,
        logger: getLogger(),
      })
    ).rejects.toThrow();
    expect(runImageOverrideBuilds).not.toHaveBeenCalled();
    expect(createSharedSvcNetwork).not.toHaveBeenCalled();
  });
});

