import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdk-local#1037: the AgentCore local commands derive `--platform` from
// the runtime's `CpuConfigurations[0].Architecture` when the flag is omitted,
// resolve it ONCE per boot, and hand the same value to the image step and to
// `docker run --platform`. The local image tags carry the architecture, so a
// `--no-build` run never reuses an image built for the other one.

const state = vi.hoisted(() => ({
  properties: {} as Record<string, unknown>,
  logicalId: 'ChatAgent',
}));

const dockerMocks = vi.hoisted(() => ({
  runDetached: vi.fn(async (_opts: { platform?: string }) => 'cid'),
  pullImage: vi.fn(async (_image: string, _skip: boolean, _platform?: string) => undefined),
}));

vi.mock('../../../src/local/docker-runner.js', async (importActual) => ({
  ...(await importActual<object>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
  pickFreePort: vi.fn(async () => 40001),
  runDetached: dockerMocks.runDetached,
  pullImage: dockerMocks.pullImage,
  streamLogs: vi.fn(() => () => undefined),
  removeContainer: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/agentcore-client.js', async (importActual) => ({
  ...(await importActual<object>()),
  waitForAgentCorePing: vi.fn(async () => undefined),
  waitForAgentCoreHttpReady: vi.fn(async () => undefined),
  invokeAgentCore: vi.fn(async () => ({
    status: 200,
    contentType: 'application/json',
    body: '{}',
    streamed: false,
  })),
}));
vi.mock('../../../src/local/agentcore-http-server.js', async (importActual) => ({
  ...(await importActual<object>()),
  startAgentCoreHttpServer: vi.fn(async () => ({
    httpUrl: 'http://127.0.0.1:5555',
    close: async () => undefined,
    setContainerPort: () => undefined,
  })),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importActual) => ({
  ...(await importActual<object>()),
  Synthesizer: class {
    async synthesize(): Promise<{ stacks: never[] }> {
      return { stacks: [] };
    }
  },
}));
vi.mock('../../../src/local/target-lister.js', async (importActual) => ({
  ...(await importActual<object>()),
  listTargets: vi.fn(() => ({ agentCoreRuntimes: [] })),
}));
vi.mock('../../../src/local/target-picker.js', async (importActual) => ({
  ...(await importActual<object>()),
  resolveSingleTarget: vi.fn(async (t: string) => t),
}));
vi.mock('../../../src/local/agentcore-resolver.js', async (importActual) => ({
  ...(await importActual<object>()),
  pickAgentCoreCandidateStack: vi.fn(() => undefined),
  // A plain (non-ECR) registry image with no asset manifest: the image step is
  // `pullImage`, whose platform argument this suite compares with `docker run`'s.
  resolveAgentCoreTarget: vi.fn(() => ({
    stack: { stackName: 'App' },
    logicalId: state.logicalId,
    protocol: 'HTTP',
    resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: state.properties },
    containerUri: 'public.ecr.aws/example/agent:1',
    environmentVariables: {},
  })),
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importActual) => ({
  ...(await importActual<object>()),
  createLocalStateProvider: vi.fn(() => undefined),
  resolveCfnFallbackRegion: vi.fn(async () => 'us-east-1'),
}));

const {
  createLocalInvokeAgentCoreCommand,
  resolveAgentCorePlatform,
  resolveAgentCoreBootPlatform,
  resolveAgentCoreImage,
  promoteSoftReloadOnPlatformChange,
} = await import('../../../src/cli/commands/local-invoke-agentcore.js');
const { createLocalStartAgentCoreCommand } = await import(
  '../../../src/cli/commands/local-start-agentcore.js'
);
const { computeCodeImageTag } = await import('../../../src/local/agentcore-code-build.js');
const { computeLocalTag } = await import('../../../src/local/docker-image-builder.js');

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

function captureConsole(): string[] {
  const lines: string[] = [];
  const sink = (...a: unknown[]): void => {
    lines.push(
      a
        .map(String)
        .join(' ')
        .replace(ANSI, '')
        .replace(/^(WARN|ERROR): /, '')
    );
  };
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation(sink);
  }
  return lines;
}

const withArch = (arch: unknown): { Properties: Record<string, unknown> } => ({
  Properties: { CpuConfigurations: [{ Architecture: arch }] },
});

describe('resolveAgentCorePlatform (#1037)', () => {
  it('an explicit --platform always wins over the template', () => {
    expect(resolveAgentCorePlatform('linux/arm64', withArch('X86_64'))).toEqual({
      platform: 'linux/arm64',
      source: 'flag',
    });
    expect(resolveAgentCorePlatform('linux/amd64', withArch('ARM64'))).toEqual({
      platform: 'linux/amd64',
      source: 'flag',
    });
  });

  it('X86_64 -> linux/amd64, ARM64 -> linux/arm64', () => {
    expect(resolveAgentCorePlatform(undefined, withArch('X86_64'))).toEqual({
      platform: 'linux/amd64',
      source: 'template',
    });
    expect(resolveAgentCorePlatform(undefined, withArch('ARM64'))).toEqual({
      platform: 'linux/arm64',
      source: 'template',
    });
  });

  it('absent, [] or an entry without Architecture -> linux/arm64 (the AWS default)', () => {
    for (const resource of [
      { Properties: {} },
      undefined,
      { Properties: { CpuConfigurations: [] } },
      { Properties: { CpuConfigurations: [{}] } },
    ]) {
      expect(resolveAgentCorePlatform(undefined, resource)).toEqual({
        platform: 'linux/arm64',
        source: 'default',
      });
    }
  });

  it('a value that is not a literal -> linux/arm64, reported unresolved', () => {
    const cases: unknown[] = [
      { 'Fn::If': ['IsX86', [{ Architecture: 'X86_64' }], [{ Architecture: 'ARM64' }]] },
      [{ 'Fn::If': ['IsX86', { Architecture: 'X86_64' }, { Architecture: 'ARM64' }] }],
      [{ Architecture: { Ref: 'Arch' } }],
      [{ Architecture: 'x86_64' }],
      [{ Architecture: 'RISCV' }],
      ['X86_64'],
      [null],
    ];
    for (const cpu of cases) {
      expect(resolveAgentCorePlatform(undefined, { Properties: { CpuConfigurations: cpu } })).toEqual(
        { platform: 'linux/arm64', source: 'unresolved' }
      );
    }
  });
});

describe('resolveAgentCoreBootPlatform warning (#1037)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns for an unresolved value naming only the logical id and the platform', () => {
    const lines = captureConsole();
    const platform = resolveAgentCoreBootPlatform(
      {},
      {
        logicalId: 'ChatAgent',
        resource: { Properties: { CpuConfigurations: [{ Architecture: { Ref: 'SecretArchParam' } }] } },
      }
    );
    expect(platform).toBe('linux/arm64');
    const warn = lines.find((l) => l.includes('CpuConfigurations'));
    expect(warn).toContain('AgentCore runtime ChatAgent');
    expect(warn).toContain('linux/arm64');
    expect(warn).not.toContain('SecretArchParam');
  });

  it('does not warn for a literal, absent, or flag-chosen platform', () => {
    const lines = captureConsole();
    resolveAgentCoreBootPlatform({}, { logicalId: 'A', resource: withArch('X86_64') });
    resolveAgentCoreBootPlatform({}, { logicalId: 'A', resource: { Properties: {} } });
    resolveAgentCoreBootPlatform(
      { platform: 'linux/amd64' },
      { logicalId: 'A', resource: withArch({ Ref: 'X' }) }
    );
    expect(lines.filter((l) => l.includes('not a literal'))).toEqual([]);
  });
});

describe('local image tags carry the architecture (#1037)', () => {
  it('computeCodeImageTag differs per architecture', () => {
    const arm = computeCodeImageTag('/src', 'PYTHON_3_12', ['app.py'], 'FROM x', 'arm64');
    const x86 = computeCodeImageTag('/src', 'PYTHON_3_12', ['app.py'], 'FROM x', 'x86_64');
    expect(arm).not.toBe(x86);
    expect(arm).toMatch(/^cdkl-agentcore-code-[0-9a-f]{16}$/);
    expect(x86).toMatch(/^cdkl-agentcore-code-[0-9a-f]{16}$/);
  });

  it('computeLocalTag differs per architecture and keeps the arch-less digest', () => {
    const source = { directory: 'asset.abc' };
    const arm = computeLocalTag(source, 'arm64');
    const x86 = computeLocalTag(source, 'x86_64');
    expect(arm).not.toBe(x86);
    expect(computeLocalTag(source)).not.toBe(arm);
    expect(computeLocalTag(source)).toBe(computeLocalTag(source));
  });
});

describe('resolveAgentCoreImage threads the caller platform into the pull (#1037)', () => {
  beforeEach(() => dockerMocks.pullImage.mockClear());

  it('pulls the variant docker run will use', async () => {
    const resolved = {
      stack: { stackName: 'App' },
      logicalId: 'ChatAgent',
      resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
      containerUri: 'public.ecr.aws/example/agent:1',
      environmentVariables: {},
      protocol: 'HTTP',
    } as never;
    await resolveAgentCoreImage(resolved, { pull: true, build: true } as never, 'linux/amd64');
    expect(dockerMocks.pullImage).toHaveBeenCalledWith(
      'public.ecr.aws/example/agent:1',
      false,
      'linux/amd64'
    );
  });
});

describe('build and run receive the same resolved platform (#1037)', () => {
  let sigint: NodeJS.SignalsListener[];
  let sigterm: NodeJS.SignalsListener[];

  beforeEach(() => {
    sigint = process.listeners('SIGINT');
    sigterm = process.listeners('SIGTERM');
    dockerMocks.runDetached.mockClear();
    dockerMocks.pullImage.mockClear();
    state.properties = {};
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    for (const l of process.listeners('SIGINT')) if (!sigint.includes(l)) process.off('SIGINT', l);
    for (const l of process.listeners('SIGTERM')) if (!sigterm.includes(l)) process.off('SIGTERM', l);
    vi.restoreAllMocks();
  });

  async function invoke(extra: string[]): Promise<void> {
    captureConsole();
    const cmd = createLocalInvokeAgentCoreCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['ChatAgent', '--app', 'x', ...extra], {
      from: 'user',
    });
  }

  async function serve(extra: string[]): Promise<void> {
    const lines = captureConsole();
    const cmd = createLocalStartAgentCoreCommand({
      synthesizer: { synthesize: async () => ({ stacks: [] }) } as never,
    });
    // The command blocks until ^C by design; wait for its ready banner.
    void cmd.parseAsync(['ChatAgent', '--app', 'x', ...extra], { from: 'user' });
    for (let i = 0; i < 400 && !lines.includes('Press ^C to shut down.'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(lines).toContain('Press ^C to shut down.');
  }

  const platforms = (): { pulled: unknown; run: unknown } => ({
    pulled: dockerMocks.pullImage.mock.calls[0]?.[2],
    run: dockerMocks.runDetached.mock.calls[0]?.[0]?.platform,
  });

  for (const [name, run] of [
    ['invoke-agentcore', invoke],
    ['start-agentcore', serve],
  ] as const) {
    it(`${name}: X86_64 runtime -> linux/amd64 for both the pull and docker run`, async () => {
      state.properties = { CpuConfigurations: [{ Architecture: 'X86_64' }] };
      await run([]);
      expect(platforms()).toEqual({ pulled: 'linux/amd64', run: 'linux/amd64' });
    });

    it(`${name}: no CpuConfigurations -> linux/arm64 for both`, async () => {
      await run([]);
      expect(platforms()).toEqual({ pulled: 'linux/arm64', run: 'linux/arm64' });
    });

    it(`${name}: explicit --platform wins over an X86_64 runtime for both`, async () => {
      state.properties = { CpuConfigurations: [{ Architecture: 'X86_64' }] };
      await run(['--platform', 'linux/arm64']);
      expect(platforms()).toEqual({ pulled: 'linux/arm64', run: 'linux/arm64' });
    });
  }
});

// The `--watch` rebuild closures are inline in the command bodies (no seam to
// drive them without a live file watcher), so their wiring is pinned on the
// source the way `watch-shutdown-wiring.test.ts` pins the shutdown order.
const read = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../../src/cli/commands/${name}`, import.meta.url)),
    'utf8'
  );

describe('--watch rebuild re-resolves the platform and threads it to build and run (#1037)', () => {
  for (const [file, resolvedVar] of [
    ['local-invoke-agentcore.ts', 'newResolved'],
    ['local-start-agentcore.ts', 'freshResolved'],
  ] as const) {
    it(file, () => {
      const src = read(file);
      // No site hands the raw (possibly undefined) flag to docker run.
      expect(src).not.toContain('platform: options.platform');
      const rebuild = new RegExp(
        `const newPlatform = resolveAgentCoreBootPlatform\\(options, ${resolvedVar}\\);\\s*` +
          `const newImage = await resolveAgentCoreImage\\(\\s*${resolvedVar},\\s*options,\\s*newPlatform,` +
          `[\\s\\S]*?runDetached\\(\\{[\\s\\S]*?platform: newPlatform,`
      );
      expect(src).toMatch(rebuild);
    });
  }
});

describe('a --watch soft reload is promoted to a rebuild when the platform changed (#1037)', () => {
  const soft = {
    kind: 'soft-reload' as const,
    reason: 'source only',
    newAssetSourceDir: '/cdk.out/asset.new',
  };

  it('promotes when the re-synthesized runtime resolves another platform', () => {
    const v = promoteSoftReloadOnPlatformChange(soft, 'linux/amd64', 'linux/arm64');
    expect(v.kind).toBe('rebuild');
  });

  it('keeps the soft reload when the platform is unchanged, and leaves a rebuild alone', () => {
    expect(promoteSoftReloadOnPlatformChange(soft, 'linux/arm64', 'linux/arm64')).toBe(soft);
    const rebuild = { kind: 'rebuild' as const, reason: 'x' };
    expect(promoteSoftReloadOnPlatformChange(rebuild, 'linux/amd64', 'linux/arm64')).toBe(rebuild);
  });

  // Both reload closures are inline; pin that each consults the helper against
  // the LIVE platform and advances it after a rebuild.
  it('both commands consult it and track the live platform', () => {
    const invoke = read('local-invoke-agentcore.ts');
    expect(invoke).toMatch(
      /verdict = promoteSoftReloadOnPlatformChange\(\s*verdict,[\s\S]*?livePlatform\s*\)/
    );
    expect(invoke).toMatch(/if \(rebuiltPlatform !== undefined\) livePlatform = rebuiltPlatform;/);
    expect(invoke).toMatch(/platform: newPlatform,\s*\};/);
    const start = read('local-start-agentcore.ts');
    expect(start).toMatch(
      /verdict = promoteSoftReloadOnPlatformChange\(\s*verdict,[\s\S]*?livePlatform\s*\)/
    );
    expect(start).toContain('livePlatform = newPlatform;');
  });
});
