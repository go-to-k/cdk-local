/**
 * Keep this module dependency-free so consumers that mock ecs-task-runner.js still get the real
 * logic.
 */
import type { ResolvedEcsTask } from './ecs-task-resolver.js';

export function resolveEcsTaskPlatform(
  task: Pick<ResolvedEcsTask, 'runtimePlatform'>,
  platformOverride: string | undefined
): string | undefined {
  if (platformOverride) return platformOverride;
  if (task.runtimePlatform) {
    return task.runtimePlatform.cpuArchitecture === 'ARM64' ? 'linux/arm64' : 'linux/amd64';
  }
  return undefined;
}
