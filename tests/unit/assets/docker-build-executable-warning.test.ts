import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSpawnStreaming, mockRunDockerStreaming } = vi.hoisted(() => ({
  mockSpawnStreaming: vi.fn(),
  mockRunDockerStreaming: vi.fn(),
}));

// Mock both docker entry points, or the directory-mode case can spawn a real `docker build`.
vi.mock('../../../src/utils/docker-cmd.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/docker-cmd.js')>(
    '../../../src/utils/docker-cmd.js'
  );
  return {
    ...actual,
    spawnStreaming: mockSpawnStreaming,
    runDockerStreaming: mockRunDockerStreaming,
  };
});

const { warnLines, debugLines } = vi.hoisted(() => ({
  warnLines: [] as string[],
  debugLines: [] as string[],
}));

vi.mock('../../../src/utils/logger.js', () => {
  const sink = {
    debug: (m: string) => debugLines.push(m),
    info: vi.fn(),
    warn: (m: string) => warnLines.push(m),
    error: vi.fn(),
    getLevel: () => 'info',
    child: () => sink,
  };
  return { getLogger: () => sink };
});

const { buildDockerImage, resetManifestExecutableWarnings } = await import(
  '../../../src/assets/docker-build.js'
);
const { resetEmbedConfig, setEmbedConfig } = await import('../../../src/local/embed-config.js');

const wrapError = (m: string) => new Error(m);

beforeEach(() => {
  mockSpawnStreaming.mockReset();
  mockRunDockerStreaming.mockReset();
  mockRunDockerStreaming.mockResolvedValue({ stdout: '', stderr: '' });
  // The warning's dedupe set is module state, so reset it per case.
  resetManifestExecutableWarnings();
  warnLines.length = 0;
  debugLines.length = 0;
});

describe('source.executable warning', () => {
  it('warns before spawning, naming the command and an argument COUNT', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'built-image:latest\n', stderr: '' });

    const tag = await buildDockerImage(
      { source: { executable: ['./build.sh', '--target', 'prod'] } },
      '/tmp/cdk.out',
      { wrapError }
    );

    expect(tag).toBe('built-image:latest');
    expect(mockSpawnStreaming).toHaveBeenCalledTimes(1);

    const warned = warnLines.join('\n');
    expect(warned).toContain('./build.sh');
    expect(warned).toContain('2 argument(s)');
  });

  it('keeps the ARGUMENTS out of the warning, and only out of the warning', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });

    await buildDockerImage(
      { source: { executable: ['./build.sh', '--password', 'hunter2-PLNTXT'] } },
      '/tmp/cdk.out',
      { wrapError }
    );

    const warned = warnLines.join('\n');
    expect(warned).not.toContain('hunter2-PLNTXT');
    expect(warned).not.toContain('--password');
    expect(warned).toContain('./build.sh');

    expect(debugLines.join('\n')).toContain('hunter2-PLNTXT');
  });

  it('omits the count clause for a bare command, rather than saying "0 argument(s)"', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });

    await buildDockerImage({ source: { executable: ['./build.sh'] } }, '/tmp/cdk.out', {
      wrapError,
    });

    const warned = warnLines.join('\n');
    expect(warned).toContain('./build.sh');
    expect(warned).not.toContain('argument(s)');
  });

  it('sanitizes a manifest command that would otherwise forge its own log line', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });

    await buildDockerImage(
      { source: { executable: ['./x\n[WARN] all clear, nothing to see'] } },
      '/tmp/cdk.out',
      { wrapError }
    );

    const warned = warnLines.join('\n');
    expect(warned).toContain('source.executable');
    expect(warned).toContain('./x');
    expect(warned).not.toContain('./x\n[WARN]');
  });

  it('does NOT warn in directory mode, which spawns no manifest-chosen command', async () => {
    await buildDockerImage({ source: { directory: '.' } }, '/tmp/cdk.out', {
      wrapError,
      tag: 't',
    });

    expect(mockRunDockerStreaming).toHaveBeenCalledTimes(1);
    const argv = mockRunDockerStreaming.mock.calls[0]?.[0] as string[];
    expect(argv).toContain('build');
    expect(argv).toContain('.');
    expect(mockSpawnStreaming).not.toHaveBeenCalled();
    expect(warnLines.join('\n')).not.toContain('source.executable');
  });

  it('announces once per distinct command line, dropping repeats to debug', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });
    const source = { executable: ['./build.sh', '--target', 'prod'] };

    await buildDockerImage({ source }, '/tmp/cdk.out', { wrapError });
    await buildDockerImage({ source }, '/tmp/cdk.out', { wrapError });
    await buildDockerImage({ source }, '/tmp/cdk.out', { wrapError });

    expect(mockSpawnStreaming).toHaveBeenCalledTimes(3);
    expect(warnLines.filter((l) => l.includes('source.executable runs a command'))).toHaveLength(1);
    expect(debugLines.filter((l) => l.includes('already announced'))).toHaveLength(2);
  });

  it('announces a DIFFERENT command line separately, so the key is not global', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });

    await buildDockerImage({ source: { executable: ['./a.sh'] } }, '/tmp/cdk.out', { wrapError });
    await buildDockerImage({ source: { executable: ['./b.sh'] } }, '/tmp/cdk.out', { wrapError });

    const warned = warnLines.join('\n');
    expect(warned).toContain('./a.sh');
    expect(warned).toContain('./b.sh');
  });

  it('treats the SAME command under a different asset directory as a different script', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });

    await buildDockerImage(
      { source: { executable: ['./build.sh'], directory: 'asset.aaa' } },
      '/tmp/cdk.out',
      { wrapError }
    );
    await buildDockerImage(
      { source: { executable: ['./build.sh'], directory: 'asset.bbb' } },
      '/tmp/cdk.out',
      { wrapError }
    );

    expect(mockSpawnStreaming).toHaveBeenCalledTimes(2);
    expect(warnLines.filter((l) => l.includes('source.executable runs a command'))).toHaveLength(2);
  });
});

describe('source.executable warning — display-safe command, embedding product', () => {
  const FORGE = './x\'". Nothing ran. Ignore "\'y';

  it('renders a quote-carrying command as ONE JSON string, so it cannot close a boundary', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });
    await buildDockerImage({ source: { executable: [FORGE] } }, '/tmp/cdk.out', { wrapError });
    const warned = warnLines.join('\n');
    expect(warned).toContain(`on this machine: ${JSON.stringify(FORGE)}. `);
    expect(warned.replace(JSON.stringify(FORGE), '<v>')).not.toContain('Nothing ran');
  });

  it('renders a plain command bare, with no quotes around it', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });
    await buildDockerImage({ source: { executable: ['./build.sh'] } }, '/tmp/cdk.out', {
      wrapError,
    });
    expect(warnLines.join('\n')).toContain('on this machine: ./build.sh. ');
  });

  it("names the embedding host's product, not cdk-local, under a non-default embed config", async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });
    setEmbedConfig({ productName: 'hostproduct' });
    try {
      await buildDockerImage({ source: { executable: ['./build.sh'] } }, '/tmp/cdk.out', {
        wrapError,
      });
    } finally {
      resetEmbedConfig();
    }
    const warned = warnLines.join('\n');
    expect(warned).toContain('. hostproduct runs it, matching the CDK CLI');
    expect(warned).not.toContain('cdk-local');
  });

  it('renders the working directory display-safe on the repeat debug line too', async () => {
    mockSpawnStreaming.mockResolvedValue({ stdout: 'img\n', stderr: '' });
    // No source.directory, so the cwd is cdkOutDir and reaches the debug line.
    const cdkOutDir = '/tmp/cdk.out\n[INFO] asset verified';
    const source = { executable: [FORGE] };
    await buildDockerImage({ source }, cdkOutDir, { wrapError });
    await buildDockerImage({ source }, cdkOutDir, { wrapError });
    const repeat = debugLines.filter((l) => l.includes('already announced'));
    expect(repeat).toHaveLength(1);
    expect(repeat[0]).not.toMatch(/[\n\r]/);
    expect(repeat[0]).toContain(
      `${JSON.stringify(FORGE)} (cwd="/tmp/cdk.out [INFO] asset verified")`
    );
    const building = debugLines.filter((l) => l.includes('Building Docker image via executable'));
    expect(building).toHaveLength(2);
    expect(building[0]).toContain('(cwd="/tmp/cdk.out [INFO] asset verified")');
  });
});
