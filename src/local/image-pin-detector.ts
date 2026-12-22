import type { ResolvedEcsService } from './ecs-service-resolver.js';
import type { ResolvedEcsImage } from './ecs-task-resolver.js';

/**
 * Issue #234 — detect whether a booted ECS service's representative
 * container image is a local CDK docker-image asset (i.e. one the
 * `--watch` reload pathway can actually rebuild from local source) or
 * a deployed-registry pin (ECR / public registry) the rolling primitive
 * would re-pull byte-identical from on every save.
 *
 * The "representative" container picks the first essential container,
 * falling back to the first container if no container is marked
 * essential — same heuristic {@link loadAssetContextForTarget} (the
 * source-change classifier's context loader) uses for picking the
 * image whose asset hash drives the rebuild-vs-soft-reload decision.
 * Multi-essential tasks with mixed image kinds are rare; both call
 * sites of this helper (the boot-time `--watch` warn + the reload-time
 * skip guard) match on that same first-essential anchor so the
 * verdict surfaced to the user aligns with what the classifier sees.
 *
 * Host-side use case: cdkd and other shim hosts that wrap
 * `runEcsServiceEmulator` reuse this helper to produce the same
 * boot-time WARN + reload-time skip diagnostics under `--watch` when
 * the deployed image is pinned by `--from-cfn-stack` against a
 * `ContainerImage.fromEcrRepository(...)` service. Without this
 * helper a host would silently inherit the same no-op-disguised-as-
 * success symptom issue #234 documents.
 *
 * @internal — not part of the semver-covered public surface; exposed
 * via `cdk-local/internal` only. The stable entry point for hosts is
 * the emulator (`runEcsServiceEmulator`); call this directly only if
 * you need to reproduce the per-target image-kind classification.
 */

function representativeImage(service: ResolvedEcsService): ResolvedEcsImage | undefined {
  const essential = service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
  return essential?.image;
}

/** Must stay in sync with the non-asset bail-out in loadAssetContextForTarget. */
export function isLocalCdkAssetImage(service: ResolvedEcsService): boolean {
  const image = representativeImage(service);
  return image !== undefined && image.kind === 'cdk-asset';
}

export function describePinnedImageUri(service: ResolvedEcsService): string | undefined {
  const image = representativeImage(service);
  if (!image) return undefined;
  if (image.kind === 'cdk-asset') return undefined;
  if (image.kind === 'same-stack-ecr') return `same-stack ECR repository ${image.repoLogicalId}`;
  if (image.kind === 'unresolved') return 'an image that could not be resolved';
  return image.uri;
}

export interface PinnedTargetEntry {
  target: string;
  label?: string;
  aliases: string[];
}

export function imageOverrideKeyAliases(service: ResolvedEcsService): string[] {
  const out = new Set<string>([
    service.serviceLogicalId,
    `${service.stack.stackName}:${service.serviceLogicalId}`,
    service.serviceDisplayName,
    service.serviceName,
  ]);
  out.delete('');
  return [...out];
}
export function listPinnedTargets(
  resolvedServices: Iterable<{ target: string; service: ResolvedEcsService }>
): PinnedTargetEntry[] {
  const out: PinnedTargetEntry[] = [];
  for (const { target, service } of resolvedServices) {
    if (isLocalCdkAssetImage(service)) continue;
    const label = describePinnedImageUri(service);
    out.push({
      target,
      ...(label !== undefined && { label }),
      aliases: imageOverrideKeyAliases(service),
    });
  }
  return out;
}
