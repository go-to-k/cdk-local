import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResolvedEcsTask, ResolvedEcsContainer } from '../../../src/local/ecs-task-resolver.js';

// Mock the image-override engine so the run-task wiring (issue #388) is tested
// without `docker build` / a real synth — the engine itself has its own suite.
const hoisted = vi.hoisted(() => ({
  parseImageOverrideFlags: vi.fn(),
  resolveImageOverrides: vi.fn(),
  enforceImageOverrideOrphans: vi.fn(),
  runImageOverrideBuilds: vi.fn(),
}));

vi.mock('../../../src/local/image-override-engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/image-override-engine.js')>();
  return { ...actual, ...hoisted };
});

const { resolveRunTaskImageOverride } = await import('../../../src/cli/commands/local-run-task.js');

/** A minimal RawImageOverrideFlags-shaped object (only the read fields). */
function rawFlags(over: Partial<{ explicit: Map<string, string>; pickerPaths: string[]; perService: Map<string, unknown> }> = {}) {
  return {
    explicit: over.explicit ?? new Map<string, string>(),
    pickerPaths: over.pickerPaths ?? [],
    globals: { buildArgs: new Map(), buildSecrets: new Map() },
    perService: over.perService ?? new Map(),
  };
}

function container(name: string, kind: ResolvedEcsContainer['image']['kind'], essential = true): ResolvedEcsContainer {
  const image =
    kind === 'cdk-asset'
      ? { kind: 'cdk-asset' as const }
      : kind === 'ecr'
        ? { kind: 'ecr' as const, uri: '111.dkr.ecr.us-east-1.amazonaws.com/repo:tag', account: '111', region: 'us-east-1' }
        : { kind: 'public' as const, uri: 'public.ecr.aws/x/y:latest' };
  return { name, image, essential } as unknown as ResolvedEcsContainer;
}

function task(containers: ResolvedEcsContainer[]): ResolvedEcsTask {
  return {
    stack: { stackName: 'MyStack' },
    taskDefinitionLogicalId: 'MyTaskDef',
    family: 'fam',
    resource: { Type: 'AWS::ECS::TaskDefinition' },
    containers,
  } as unknown as ResolvedEcsTask;
}

beforeEach(() => {
  hoisted.parseImageOverrideFlags.mockReset().mockReturnValue(rawFlags());
  hoisted.resolveImageOverrides.mockReset().mockResolvedValue(new Map());
  hoisted.enforceImageOverrideOrphans.mockReset();
  hoisted.runImageOverrideBuilds.mockReset().mockResolvedValue(new Map());
});

describe('resolveRunTaskImageOverride (issue #388)', () => {
  it('short-circuits for a local CDK-asset task with no override flags', async () => {
    const result = await resolveRunTaskImageOverride({
      task: task([container('web', 'cdk-asset')]),
      target: 'MyStack/MyTaskDef',
      options: {},
    });
    expect(result).toEqual({});
    expect(hoisted.resolveImageOverrides).not.toHaveBeenCalled();
    expect(hoisted.runImageOverrideBuilds).not.toHaveBeenCalled();
  });

  it('reports pinnedUncovered when a pinned image gets no override', async () => {
    hoisted.resolveImageOverrides.mockResolvedValue(new Map()); // nothing covered
    const result = await resolveRunTaskImageOverride({
      task: task([container('web', 'ecr')]),
      target: 'MyStack/MyTaskDef',
      options: { interactiveOverrides: false },
    });
    expect(result.pinnedUncovered).toBe(true);
    expect(result.imageOverrideByContainer).toBeUndefined();
    // The pinned target + a (no-op) resolve still ran (no short-circuit).
    expect(hoisted.resolveImageOverrides).toHaveBeenCalledWith(
      expect.objectContaining({ pinnedTargets: ['MyStack/MyTaskDef'] })
    );
    expect(hoisted.runImageOverrideBuilds).not.toHaveBeenCalled();
  });

  it('builds + threads the override tag keyed on the essential container', async () => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({ explicit: new Map([['MyStack/MyTaskDef', './Dockerfile']]) })
    );
    hoisted.resolveImageOverrides.mockResolvedValue(new Map([['MyStack/MyTaskDef', {}]]));
    hoisted.runImageOverrideBuilds.mockResolvedValue(
      new Map([['MyStack/MyTaskDef', 'cdk-local-override-mytaskdef-abc:local']])
    );
    const result = await resolveRunTaskImageOverride({
      task: task([container('sidecar', 'ecr', false), container('app', 'ecr', true)]),
      target: 'MyStack/MyTaskDef',
      options: { imageOverride: ['./Dockerfile'] },
    });
    expect(result.imageOverrideByContainer).toEqual(
      new Map([['app', 'cdk-local-override-mytaskdef-abc:local']])
    );
  });

  it('builds the override for the platform the task runs as (#1038)', async () => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({ explicit: new Map([['MyStack/MyTaskDef', './Dockerfile']]) })
    );
    hoisted.resolveImageOverrides.mockResolvedValue(new Map([['MyStack/MyTaskDef', {}]]));
    const arm = {
      ...task([container('app', 'ecr', true)]),
      runtimePlatform: { cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' },
    } as unknown as ResolvedEcsTask;
    const platformArg = async (platform?: string): Promise<unknown> => {
      hoisted.runImageOverrideBuilds.mockClear();
      await resolveRunTaskImageOverride({
        task: arm,
        target: 'MyStack/MyTaskDef',
        options: { imageOverride: ['./Dockerfile'], ...(platform && { platform }) },
      });
      const byTarget = hoisted.runImageOverrideBuilds.mock.calls[0]![1] as Map<string, unknown>;
      return byTarget.get('MyStack/MyTaskDef');
    };
    expect(await platformArg()).toBe('linux/arm64');
    expect(await platformArg('linux/amd64')).toBe('linux/amd64');
  });

  it('classifies a public-registry image as pinned (parity with the ecr pin)', async () => {
    hoisted.resolveImageOverrides.mockResolvedValue(new Map());
    const result = await resolveRunTaskImageOverride({
      task: task([container('web', 'public')]),
      target: 'MyStack/MyTaskDef',
      options: { interactiveOverrides: false },
    });
    expect(result.pinnedUncovered).toBe(true);
    expect(hoisted.resolveImageOverrides).toHaveBeenCalledWith(
      expect.objectContaining({ pinnedTargets: ['MyStack/MyTaskDef'] })
    );
  });

  it('keys the override on the first container when none is marked essential', async () => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({ explicit: new Map([['MyStack/MyTaskDef', './Dockerfile']]) })
    );
    hoisted.resolveImageOverrides.mockResolvedValue(new Map([['MyStack/MyTaskDef', {}]]));
    hoisted.runImageOverrideBuilds.mockResolvedValue(new Map([['MyStack/MyTaskDef', 'tag:local']]));
    // Both containers non-essential => representative is the first (`first`).
    const result = await resolveRunTaskImageOverride({
      task: task([container('first', 'ecr', false), container('second', 'ecr', false)]),
      target: 'MyStack/MyTaskDef',
      options: { imageOverride: ['./Dockerfile'] },
    });
    expect(result.imageOverrideByContainer).toEqual(new Map([['first', 'tag:local']]));
  });

  it('throws under --strict-overrides when the pinned image stays uncovered', async () => {
    hoisted.resolveImageOverrides.mockResolvedValue(new Map()); // uncovered
    await expect(
      resolveRunTaskImageOverride({
        task: task([container('web', 'ecr')]),
        target: 'MyStack/MyTaskDef',
        options: { strictOverrides: true, interactiveOverrides: false },
      })
    ).rejects.toThrow(/strict-overrides/);
  });

  it('propagates an orphaned per-service build-input flag error', async () => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({ perService: new Map([['MyStack/MyTaskDef', {}]]) })
    );
    hoisted.enforceImageOverrideOrphans.mockImplementation(() => {
      throw new Error('orphaned --image-build-arg');
    });
    await expect(
      resolveRunTaskImageOverride({
        task: task([container('web', 'cdk-asset')]),
        target: 'MyStack/MyTaskDef',
        options: { imageBuildArg: ['MyStack/MyTaskDef:K=V'] },
      })
    ).rejects.toThrow(/orphaned/);
  });

  // Issue #659 — the explicit key need not be the exact target string typed on
  // the command line: the task definition's logical id (bare or stack-qualified)
  // and its construct id resolve to it, for the override AND the per-service
  // build inputs. The real `canonicalizeImageOverrideKeys` runs here.
  it.each([
    ['the bare logical id', 'MyTaskDef'],
    ['the stack-qualified logical id', 'MyStack:MyTaskDef'],
    ['the construct id from aws:cdk:path', 'NginxTask'],
  ])('resolves an explicit key naming %s to the target', async (_label, key) => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({
        explicit: new Map([[key, './Dockerfile']]),
        perService: new Map([[key, { buildArgs: new Map([['K', 'V']]), buildSecrets: new Map() }]]),
      })
    );
    const t = task([container('app', 'ecr')]);
    (t as unknown as { resource: unknown }).resource = {
      Type: 'AWS::ECS::TaskDefinition',
      Metadata: { 'aws:cdk:path': 'MyStack/NginxTask/Resource' },
    };
    await resolveRunTaskImageOverride({
      task: t,
      target: 'MyStack/NginxTask',
      options: { interactiveOverrides: false },
    });
    const passed = hoisted.resolveImageOverrides.mock.calls[0]![0] as {
      rawFlags: { explicit: Map<string, string>; perService: Map<string, unknown> };
    };
    expect([...passed.rawFlags.explicit.keys()]).toEqual(['MyStack/NginxTask']);
    expect([...passed.rawFlags.perService.keys()]).toEqual(['MyStack/NginxTask']);
    // The orphan check sees the SAME rewritten flags, so the per-service
    // overlay is not reported as targeting an uncovered service.
    expect(hoisted.enforceImageOverrideOrphans.mock.calls[0]![0]).toBe(passed.rawFlags);
  });

  it('leaves a key matching nothing unchanged (Stage 1 still warns about it)', async () => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({ explicit: new Map([['OtherTask', './Dockerfile']]) })
    );
    await resolveRunTaskImageOverride({
      task: task([container('app', 'ecr')]),
      target: 'MyStack/NginxTask',
      options: { interactiveOverrides: false },
    });
    const passed = hoisted.resolveImageOverrides.mock.calls[0]![0] as {
      rawFlags: { explicit: Map<string, string> };
    };
    expect([...passed.rawFlags.explicit.keys()]).toEqual(['OtherTask']);
  });
  // Issue #847 — a same-stack ECR image with no deployed state is a pin the
  // override can replace, and `--image-context` reaches the flag parser.
  it('treats a same-stack ECR image (no state) as pinned and covers it with the override', async () => {
    hoisted.parseImageOverrideFlags.mockReturnValue(
      rawFlags({ explicit: new Map([['MyStack/MyTaskDef', './apps/api/Dockerfile']]) })
    );
    hoisted.resolveImageOverrides.mockResolvedValue(new Map([['MyStack/MyTaskDef', {}]]));
    hoisted.runImageOverrideBuilds.mockResolvedValue(new Map([['MyStack/MyTaskDef', 'tag:local']]));
    const app = {
      name: 'app',
      essential: true,
      image: { kind: 'same-stack-ecr', repoLogicalId: 'Repo', unresolvedReason: 'needs state' },
    } as unknown as ResolvedEcsContainer;
    const result = await resolveRunTaskImageOverride({
      task: task([app]),
      target: 'MyStack/MyTaskDef',
      options: {
        imageOverride: ['MyStack/MyTaskDef=./apps/api/Dockerfile'],
        imageContext: ['MyStack/MyTaskDef=.'],
        interactiveOverrides: false,
      },
    });
    expect(hoisted.resolveImageOverrides).toHaveBeenCalledWith(
      expect.objectContaining({ pinnedTargets: ['MyStack/MyTaskDef'] })
    );
    expect(hoisted.parseImageOverrideFlags).toHaveBeenCalledWith(
      expect.objectContaining({ imageContext: ['MyStack/MyTaskDef=.'] })
    );
    expect(result.imageOverrideByContainer).toEqual(new Map([['app', 'tag:local']]));
  });
});

// Issue #847 — `cdkl run-task` refuses a same-stack ECR image no override
// covered, after the override pass and before the task runs.
describe('run-task same-stack ECR refusal wiring (issue #847)', () => {
  it('asserts image resolvability against runOpts.imageOverrideByContainer before runEcsTask', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const source = readFileSync(
      fileURLToPath(new URL('../../../src/cli/commands/local-run-task.ts', import.meta.url)),
      'utf-8'
    );
    const overrideIdx = source.indexOf('await resolveRunTaskImageOverride({');
    const assertIdx = source.indexOf(
      'assertEcsTaskImagesResolvable(task, runOpts.imageOverrideByContainer)'
    );
    const runIdx = source.indexOf('await runEcsTask(');
    expect(overrideIdx).toBeGreaterThan(-1);
    expect(assertIdx).toBeGreaterThan(overrideIdx);
    expect(runIdx).toBeGreaterThan(assertIdx);
  });
});
