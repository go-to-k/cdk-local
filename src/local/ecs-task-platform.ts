/**
 * #1038 — the one platform resolution every ECS consumer shares (the task
 * runner's image step and `docker run`, `--image-override` builds, and the
 * service runner's per-replica stamp). Kept in its own dependency-free module
 * so a consumer that mocks `ecs-task-runner.js` still gets the real logic.
 */
import type { ResolvedEcsTask } from './ecs-task-resolver.js';

/**
 * The docker platform for every container of an ECS task, resolved once and
 * shared by the image step (build / pull) and `docker run` (#1038): an
 * explicit `--platform` wins, else `RuntimePlatform.CpuArchitecture`
 * (`ARM64` -> `linux/arm64`, `X86_64` -> `linux/amd64`), else `undefined` —
 * no `--platform` at all, so docker uses the host's architecture (and a
 * build uses the asset's own `platform`, when it declares one).
 */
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
