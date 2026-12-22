import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { CloudMapRegistry } from '../../../src/local/cloud-map-registry.js';

const { hoisted } = vi.hoisted(() => ({
  hoisted: {
    bootCount: 0,
    attachCalls: [] as Array<{
      prefix: string;
      containerId: string;
      stopper: () => void;
      expectRestart: (() => boolean) | undefined;
    }>,
    stopperCallCount: 0,
  },
}));

vi.mock('../../../src/local/container-log-streamer.js', () => ({
  attachContainerLogStreamer: (
    prefix: string,
    containerId: string,
    opts?: { expectRestart?: () => boolean }
  ) => {
    const stopper = (): void => {
      hoisted.stopperCallCount += 1;
    };
    hoisted.attachCalls.push({ prefix, containerId, stopper, expectRestart: opts?.expectRestart });
    return stopper;
  },
}));

vi.mock('../../../src/local/ecs-task-runner.js', () => ({
  // Keep in sync with the shape of the real `createEcsRunState()`.
  createEcsRunState: () => ({
    network: undefined,
    dockerVolumeNames: [],
    startedContainers: [],
    logStoppers: [],
    publishedEndpoints: [],
  }),
  cleanupEcsRun: async () => {
    /** no-op for stream-logs unit */
  },
  runEcsTask: async (_task: unknown, _options: unknown, state: Record<string, unknown>) => {
    // `bootCount` assumes replicas boot sequentially; for parallel boot, derive ids from
    // `instance.index`.
    hoisted.bootCount += 1;
    state['network'] = {
      networkName: `net-${hoisted.bootCount}`,
      sidecarContainerId: `sc-${hoisted.bootCount}`,
      sidecarIp: '169.254.171.2',
      ownedByCaller: true,
    };
    (state['startedContainers'] as { name: string; id: string }[]).push(
      { name: 'web', id: `cid-web-${hoisted.bootCount}` },
      { name: 'sidecar', id: `cid-sidecar-${hoisted.bootCount}` }
    );
    return { exitCode: 0, state };
  },
}));

vi.mock('../../../src/local/docker-inspect.js', () => ({
  getContainerNetworkIp: async () => `172.20.0.${10 + hoisted.bootCount}`,
  getPublishedHostPort: async () => 5999,
}));

const { startEcsService, createServiceRunState, __setWaitForExitImpl, __setSleepImpl } =
  await import('../../../src/local/ecs-service-runner.js');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fakeService(): any {
  return {
    stack: { stackName: 'AppStack' },
    serviceLogicalId: 'BackendApi5F9D8C32',
    serviceName: 'BackendApi',
    serviceDisplayName: 'BackendApi',
    desiredCount: 2,
    healthCheckGracePeriodSeconds: 30,
    task: {
      taskDefinitionLogicalId: 'TD',
      family: 'fam',
      containers: [
        {
          name: 'web',
          essential: true,
          portMappings: [{ containerPort: 80, name: 'web-port' }],
        },
        {
          name: 'sidecar',
          essential: false,
          portMappings: [],
        },
      ],
      warnings: [],
    },
    loadBalancers: [],
    serviceConnect: undefined,
    serviceRegistries: [],
    warnings: [],
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function baseOpts(extra: Record<string, unknown> = {}): any {
  return {
    maxTasks: 5,
    restartPolicy: 'on-failure' as const,
    taskOptions: {
      cluster: 'cdkl',
      containerHost: '127.0.0.1',
      skipPull: true,
      keepRunning: false,
      detach: true,
    },
    discovery: { registry: new CloudMapRegistry(), cloudMapIndexByStack: new Map() },
    ...extra,
  };
}

describe('startEcsService log streaming (Issue #227)', () => {
  beforeEach(() => {
    hoisted.bootCount = 0;
    hoisted.attachCalls = [];
    hoisted.stopperCallCount = 0;
    __setSleepImpl(() => Promise.resolve());
    __setWaitForExitImpl(() => new Promise<number>(() => {}));
  });
  afterEach(() => {
    __setWaitForExitImpl(undefined);
    __setSleepImpl(undefined);
  });

  it('attaches a `docker logs -f` streamer per container per replica by default (streamLogs unspecified)', async () => {
    const runState = createServiceRunState();
    const controller = await startEcsService(fakeService(), baseOpts(), runState);

    expect(hoisted.attachCalls.length).toBe(4);
    expect(controller.runState.replicas[0]!.state.logStoppers.length).toBe(2);
    expect(controller.runState.replicas[1]!.state.logStoppers.length).toBe(2);
  });

  it('uses the `[svc=<serviceName> r=<i> c=<container>] ` prefix shape', async () => {
    const runState = createServiceRunState();
    await startEcsService(fakeService(), baseOpts(), runState);

    const prefixes = hoisted.attachCalls.map((c) => c.prefix);
    expect(prefixes).toContain('[svc=BackendApi r=0 c=web] ');
    expect(prefixes).toContain('[svc=BackendApi r=0 c=sidecar] ');
    expect(prefixes).toContain('[svc=BackendApi r=1 c=web] ');
    expect(prefixes).toContain('[svc=BackendApi r=1 c=sidecar] ');
  });

  it('attaches the streamer to the SAME docker container id `runEcsTask` recorded (load-bearing for `docker logs -f`)', async () => {
    const runState = createServiceRunState();
    await startEcsService(fakeService(), baseOpts(), runState);

    const idsByPrefix = Object.fromEntries(hoisted.attachCalls.map((c) => [c.prefix, c.containerId]));
    expect(idsByPrefix['[svc=BackendApi r=0 c=web] ']).toBe('cid-web-1');
    expect(idsByPrefix['[svc=BackendApi r=0 c=sidecar] ']).toBe('cid-sidecar-1');
    expect(idsByPrefix['[svc=BackendApi r=1 c=web] ']).toBe('cid-web-2');
    expect(idsByPrefix['[svc=BackendApi r=1 c=sidecar] ']).toBe('cid-sidecar-2');
  });

  it('binds each streamer expectRestart to its own replica softReloadInProgress', async () => {
    const runState = createServiceRunState();
    const controller = await startEcsService(fakeService(), baseOpts(), runState);
    const byPrefix = new Map(hoisted.attachCalls.map((c) => [c.prefix, c.expectRestart]));
    const r0Web = byPrefix.get('[svc=BackendApi r=0 c=web] ');
    const r1Web = byPrefix.get('[svc=BackendApi r=1 c=web] ');
    expect(r0Web?.()).toBe(false);
    controller.runState.replicas[0]!.softReloadInProgress = true;
    expect(r0Web?.()).toBe(true);
    expect(byPrefix.get('[svc=BackendApi r=0 c=sidecar] ')?.()).toBe(true);
    expect(r1Web?.()).toBe(false);
    controller.runState.replicas[0]!.softReloadInProgress = false;
    expect(r0Web?.()).toBe(false);
  });

  it('attaches NO streamer when `streamLogs: false` (`--no-logs`)', async () => {
    const runState = createServiceRunState();
    const controller = await startEcsService(
      fakeService(),
      baseOpts({ streamLogs: false }),
      runState
    );

    expect(hoisted.attachCalls.length).toBe(0);
    expect(controller.runState.replicas[0]!.state.logStoppers).toEqual([]);
    expect(controller.runState.replicas[1]!.state.logStoppers).toEqual([]);
  });

  it('attaches streamers when `streamLogs: true` is explicit (parity with default)', async () => {
    const runState = createServiceRunState();
    await startEcsService(fakeService(), baseOpts({ streamLogs: true }), runState);

    expect(hoisted.attachCalls.length).toBe(4);
  });

  it('pushes the IDENTITY returned by attachContainerLogStreamer onto state.logStoppers (drain contract)', async () => {
    const runState = createServiceRunState();
    const controller = await startEcsService(fakeService(), baseOpts(), runState);

    expect(hoisted.attachCalls.length).toBe(4);

    const stopperByPrefix = new Map(hoisted.attachCalls.map((c) => [c.prefix, c.stopper]));
    const r0Stoppers = controller.runState.replicas[0]!.state.logStoppers;
    const r1Stoppers = controller.runState.replicas[1]!.state.logStoppers;
    expect(r0Stoppers).toHaveLength(2);
    expect(r1Stoppers).toHaveLength(2);
    expect(r0Stoppers[0]).toBe(stopperByPrefix.get('[svc=BackendApi r=0 c=web] '));
    expect(r0Stoppers[1]).toBe(stopperByPrefix.get('[svc=BackendApi r=0 c=sidecar] '));
    expect(r1Stoppers[0]).toBe(stopperByPrefix.get('[svc=BackendApi r=1 c=web] '));
    expect(r1Stoppers[1]).toBe(stopperByPrefix.get('[svc=BackendApi r=1 c=sidecar] '));
  });

  it('every stopper in logStoppers is invoked when drained (matches cleanupEcsRun drain order)', async () => {
    const runState = createServiceRunState();
    const controller = await startEcsService(fakeService(), baseOpts(), runState);

    expect(hoisted.stopperCallCount).toBe(0);

    for (const stop of controller.runState.replicas[0]!.state.logStoppers) {
      stop();
    }
    expect(hoisted.stopperCallCount).toBe(2);

    for (const stop of controller.runState.replicas[1]!.state.logStoppers) {
      stop();
    }
    expect(hoisted.stopperCallCount).toBe(4);
  });
});

