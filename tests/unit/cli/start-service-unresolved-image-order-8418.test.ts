/**
 * go-to-k/cdkd#8418: `start-service` / `start-alb` resolve every target's
 * image overrides in `resolveAndBuildImageOverrides`, before any target boots.
 * An image cdk-local cannot resolve is deferred so an override can replace it;
 * one nothing covers refuses here with its own message, before any build and
 * before `--strict-overrides` would replace the message:
 *   - no flags, a CDK-asset representative, an unresolvable sidecar: refused
 *     (the no-op short-circuit used to skip every check, so earlier targets
 *     booted first);
 *   - an unresolvable representative covered by `--image-override`: built;
 *   - the same, uncovered under `--strict-overrides`: the image's message.
 *
 * REAL: the peek (context builder + resolver), flag parsing, override
 * resolution. MOCKED: `docker build`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const h = vi.hoisted(() => ({ runImageOverrideBuilds: vi.fn() }));
vi.mock('../../../src/local/image-override-engine.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runImageOverrideBuilds: h.runImageOverrideBuilds,
}));

const { resolveAndBuildImageOverrides } = await import(
  '../../../src/cli/commands/ecs-service-emulator.js'
);
const { getLogger } = await import('../../../src/utils/logger.js');

const ASSET = 'cdk-hnb659fds-container-assets-123456789012-us-east-1:0123456789abcdef';
const UNPARSEABLE = { 'Fn::If': ['Cond', 'a', 'b'] };

function service(id: string, containers: Array<{ name: string; image: unknown; essential: boolean }>) {
  return {
    [`${id}TD`]: {
      Type: 'AWS::ECS::TaskDefinition',
      Metadata: { 'aws:cdk:path': `S/${id}/TD/Resource` },
      Properties: {
        Family: id,
        NetworkMode: 'awsvpc',
        ContainerDefinitions: containers.map((c) => ({
          Name: c.name,
          Image: c.image,
          Essential: c.essential,
        })),
      },
    },
    [`${id}Svc`]: {
      Type: 'AWS::ECS::Service',
      Metadata: { 'aws:cdk:path': `S/${id}/Service` },
      Properties: { TaskDefinition: { Ref: `${id}TD` }, DesiredCount: 1 },
    },
  };
}

function stacks(resources: Record<string, unknown>) {
  return [
    {
      stackName: 'S',
      displayName: 'S',
      artifactId: 'S',
      region: 'us-east-1',
      dependencyNames: [],
      template: { Resources: resources },
    },
  ] as never;
}

let dir: string;
let dockerfile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkl-8418-svc-'));
  dockerfile = join(dir, 'Dockerfile');
  writeFileSync(dockerfile, 'FROM scratch\n');
  h.runImageOverrideBuilds.mockReset();
  h.runImageOverrideBuilds.mockImplementation(
    async (overrides: Map<string, unknown>) =>
      new Map([...overrides.keys()].map((k) => [k, `cdkl-override-${k}:local`]))
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (perTarget: string[], s: unknown, options: Record<string, unknown>) =>
  resolveAndBuildImageOverrides({
    perTarget,
    stacks: s as never,
    options: { interactiveOverrides: false, ...options } as never,
    extraStateProviders: undefined,
    logger: getLogger(),
  });

describe('start-service: image overrides and unresolvable images (go-to-k/cdkd#8418)', () => {
  it('no flags: an unresolvable sidecar behind a CDK-asset representative refuses before any target boots', async () => {
    const s = stacks({
      ...service('A', [{ name: 'app', image: ASSET, essential: true }]),
      ...service('B', [
        { name: 'app', image: ASSET, essential: true },
        { name: 'sidecar', image: UNPARSEABLE, essential: false },
      ]),
    });
    await expect(run(['S/A', 'S/B'], s, {})).rejects.toThrow(/sidecar.* has an unparseable Image property/);
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
  });

  it('an unresolvable representative covered by --image-override is built', async () => {
    const s = stacks(service('A', [{ name: 'app', image: UNPARSEABLE, essential: true }]));
    const { tags } = await run(['S/A'], s, { imageOverride: [`S/A=${dockerfile}`] });
    expect([...tags.keys()]).toEqual(['S/A']);
  });

  it('--strict-overrides keeps the image\'s own refusal when nothing covers it', async () => {
    const s = stacks(service('A', [{ name: 'app', image: UNPARSEABLE, essential: true }]));
    await expect(run(['S/A'], s, { strictOverrides: true })).rejects.toThrow(
      /app.* has an unparseable Image property/
    );
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
  });

  it('an unresolvable sidecar next to a covered representative refuses before the build', async () => {
    const s = stacks(
      service('A', [
        { name: 'app', image: UNPARSEABLE, essential: true },
        { name: 'sidecar', image: UNPARSEABLE, essential: false },
      ])
    );
    await expect(run(['S/A'], s, { imageOverride: [`S/A=${dockerfile}`] })).rejects.toThrow(
      /sidecar.* has an unparseable Image property/
    );
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
  });
});
