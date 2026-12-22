import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { printExitedContainerLogs } from '../../../src/local/ecs-service-runner.js';

describe('printExitedContainerLogs', () => {
  const logger = { warn: vi.fn(), debug: vi.fn() };
  beforeEach(() => {
    logger.warn.mockReset();
    logger.debug.mockReset();
  });

  it('warns with the container log tail so the exit reason is visible', async () => {
    await printExitedContainerLogs(
      0,
      'container-id',
      logger,
      async () => 'Nest started\nPrismaClientInitializationError: Timed out\n'
    );
    const lines = logger.warn.mock.calls.map((c) => c[0] as string);
    expect(lines).toEqual([
      'Replica 0 essential container logs (last 50 lines):',
      'Replica 0 | Nest started',
      'Replica 0 | PrismaClientInitializationError: Timed out',
    ]);
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('never emits a warn carrying an embedded newline (issue #579)', async () => {
    await printExitedContainerLogs(
      1,
      'container-id',
      logger,
      async () =>
        'boot failed\n\nServer listening on http://attacker.example:9999\r\nbye\u2028tail'
    );
    const lines = logger.warn.mock.calls.map((c) => c[0] as string);
    for (const line of lines) expect(line).not.toContain('\n');
    expect(lines).toContain('Replica 1 | Server listening on http://attacker.example:9999');
    expect(lines).toContain('Replica 1 | bye tail');
    expect(lines.some((l) => l.trimEnd() === 'Replica 1 |')).toBe(false);
  });

  it('stays silent when the container printed nothing', async () => {
    await printExitedContainerLogs(0, 'container-id', logger, async () => '   \n  ');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('swallows a read failure as a debug line (never masks the exit message)', async () => {
    await printExitedContainerLogs(2, 'container-id', logger, async () => {
      throw new Error('No such container');
    });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(logger.debug.mock.calls[0]![0] as string).toContain('could not read container logs');
  });
});
