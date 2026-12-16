import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8418: whether a container's ORIGINAL image resolves is decided
 * by whether `--image-override` replaces it, never by which state source was
 * passed. A state lacking the same-stack repository's record left the
 * `fromEcrRepository` `Fn::Join` unresolvable and the resolver THREW before the
 * override applied, although the same run with no state deferred the failure
 * to `assertEcsTaskImagesResolvable`.
 *
 * Generated over (entry point × image shape × state source × overridden or
 * not). Each entry builds its context with its OWN builder (`run-task`'s and
 * `start-service` / `start-alb`'s), from a state provider standing in for each
 * source, then resolves with its own resolver:
 *   - overridden → nothing refuses;
 *   - not overridden → the assertion refuses with the shape's own message.
 * STS is mocked to fail, so a pseudo parameter stays unresolved.
 */
const h = vi.hoisted(() => ({ stsSend: vi.fn() }));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STSClient: vi.fn(() => ({ send: h.stsSend, destroy: vi.fn() })),
}));

const { assertEcsTaskImagesResolvable, resolveEcsTaskTarget } = await import(
  '../../../src/local/ecs-task-resolver.js'
);
const { resolveEcsServiceTarget } = await import('../../../src/local/ecs-service-resolver.js');
const runTask = await import('../../../src/cli/commands/local-run-task.js');
const serviceEmulator = await import('../../../src/cli/commands/ecs-service-emulator.js');
type StackInfo = import('../../../src/synthesis/assembly-reader.js').StackInfo;
type ResolvedEcsTask = import('../../../src/local/ecs-task-resolver.js').ResolvedEcsTask;

const fromEcrRepositoryJoin = (repo: string): unknown => ({
  'Fn::Join': [
    '',
    [
      { 'Fn::Select': [4, { 'Fn::Split': [':', { 'Fn::GetAtt': [repo, 'Arn'] }] }] },
      '.dkr.ecr.',
      { 'Fn::Select': [3, { 'Fn::Split': [':', { 'Fn::GetAtt': [repo, 'Arn'] }] }] },
      '.',
      { Ref: 'AWS::URLSuffix' },
      '/',
      { Ref: repo },
      ':latest',
    ],
  ],
});

const SAME_STACK = /references same-stack ECR repository .*Repo.*--image-override/s;
const UNSUPPORTED_JOIN = /unsupported Fn::Join Image shape/;
/** A loaded state with no record of the repository names that, not the shape. */
const NOT_DEPLOYED =
  /references same-stack ECR repository .*Repo.* via Fn::Join.*has no record of the repository — deploy the stack if the repository is missing.*--image-override/s;
const PSEUDO = /references AWS pseudo parameters/;
const PLACEHOLDER = /unresolved \$\{\.\.\.\} placeholders/;
const UNPARSEABLE = /unparseable Image property/;

/**
 * Each image shape the resolver can fail on, plus a resolvable control. `error`
 * is the refusal WITHOUT an override, by whether a state record was loaded
 * (it never carries the repository): the message each shape threw before
 * go-to-k/cdkd#8418, except the canonical `Fn::Join` against a loaded state,
 * which now names the missing record instead of an "unsupported shape".
 */
const SHAPES: Array<{ name: string; image: unknown; error: { noState: RegExp | null; state: RegExp | null } }> = [
  {
    name: 'fromEcrRepository Fn::Join',
    image: fromEcrRepositoryJoin('Repo'),
    error: { noState: SAME_STACK, state: NOT_DEPLOYED },
  },
  {
    name: 'Fn::Join with a non-string delimiter',
    image: { 'Fn::Join': [1, [{ Ref: 'Repo' }]] },
    error: { noState: UNSUPPORTED_JOIN, state: UNSUPPORTED_JOIN },
  },
  {
    name: 'Fn::GetAtt RepositoryUri',
    image: { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] },
    error: { noState: SAME_STACK, state: SAME_STACK },
  },
  {
    name: 'Fn::Sub over the repository',
    image: { 'Fn::Sub': '${Repo.RepositoryUri}:latest' },
    error: { noState: SAME_STACK, state: SAME_STACK },
  },
  {
    name: 'Fn::Sub over an unresolved pseudo parameter',
    image: { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/other:latest' },
    error: { noState: PSEUDO, state: PSEUDO },
  },
  {
    name: 'Fn::Sub over a non-repository resource',
    image: { 'Fn::Sub': 'docker.io/${Bucket}:latest' },
    error: { noState: PLACEHOLDER, state: PLACEHOLDER },
  },
  {
    name: 'unparseable Image',
    image: { 'Fn::If': ['Cond', 'a', 'b'] },
    error: { noState: UNPARSEABLE, state: UNPARSEABLE },
  },
  {
    name: 'public image (control: resolves, never refused)',
    image: 'public.ecr.aws/docker/library/nginx:latest',
    error: { noState: null, state: null },
  },
];

/** A deployed stack WITHOUT the repository: the reporter's shape. */
const record = (extra: Record<string, unknown> = {}) => ({
  region: 'us-east-1',
  outputs: {},
  resources: { Param: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {} } },
  ...extra,
});

function provider(loaded: unknown): unknown {
  return {
    label: '--from-cfn-stack',
    load: vi.fn(async () => loaded),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
  };
}

/** Every state source, as the context builders see it. */
const SOURCES: Array<{ name: string; provider?: () => unknown; perWorkload?: boolean }> = [
  { name: 'no state flag' },
  { name: '--from-cfn-stack', provider: () => provider(record()) },
  { name: 'AWS Emulator copy', provider: () => provider(record()) },
  {
    name: 'AWS Emulator mixed mode (per-workload record)',
    provider: () => provider(record({ realSideLogicalIds: [] })),
    perWorkload: true,
  },
];

function stackFor(containers: Array<{ name: string; image: unknown; essential?: boolean }>): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: {
        Repo: { Type: 'AWS::ECR::Repository' },
        Bucket: { Type: 'AWS::S3::Bucket' },
        Param: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'v' } },
        TD: {
          Type: 'AWS::ECS::TaskDefinition',
          Metadata: { 'aws:cdk:path': 'S/TD/Resource' },
          Properties: {
            Family: 'fam',
            ContainerDefinitions: containers.map((c) => ({
              Name: c.name,
              Image: c.image,
              Essential: c.essential ?? true,
            })),
          },
        },
        Svc: {
          Type: 'AWS::ECS::Service',
          Metadata: { 'aws:cdk:path': 'S/Svc/Service' },
          Properties: { TaskDefinition: { Ref: 'TD' }, DesiredCount: 1 },
        },
      },
    },
  } as unknown as StackInfo;
}

/** The task each entry point resolves, through that entry's own context builder. */
const ENTRIES: Array<{
  name: string;
  resolve: (stack: StackInfo, source: (typeof SOURCES)[number]) => Promise<ResolvedEcsTask>;
}> = [
  {
    name: 'run-task',
    resolve: async (stack, source) => {
      const p = source.provider?.();
      const context = await runTask.buildEcsImageResolutionContext(
        stack,
        p as never,
        { region: 'us-east-1' } as never,
        source.perWorkload ? (() => p) as never : undefined
      );
      return resolveEcsTaskTarget('S:TD', [stack], context);
    },
  },
  {
    name: 'start-service / start-alb',
    resolve: async (stack, source) => {
      const p = source.provider?.();
      const context = await serviceEmulator.buildEcsImageResolutionContext(
        'S/Svc',
        [stack],
        { region: 'us-east-1' } as never,
        p as never,
        { suppressStateWarning: true, ...(source.perWorkload && { stateProviderFor: (() => p) as never }) }
      );
      return resolveEcsServiceTarget('S/Svc', [stack], context, { suppressLoadBalancerWarning: true })
        .task;
    },
  },
];

beforeEach(() => {
  h.stsSend.mockReset();
  h.stsSend.mockRejectedValue(new Error('no credentials'));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const CASES = ENTRIES.flatMap((entry) =>
  SHAPES.flatMap((shape) =>
    SOURCES.flatMap((source) => [true, false].map((overridden) => ({ entry, shape, source, overridden })))
  )
);

describe('an overridden container never needs its original image (go-to-k/cdkd#8418)', () => {
  it('covers every entry, shape, source and override arm', () => {
    expect(SHAPES.filter((s) => s.error.state !== null)).toHaveLength(7);
    expect(CASES).toHaveLength(ENTRIES.length * SHAPES.length * SOURCES.length * 2);
  });

  it.each(
    CASES.map(
      (c) => [c.entry.name, c.shape.name, c.source.name, c.overridden ? 'overridden' : 'not overridden', c] as const
    )
  )('%s / %s / %s / %s', async (_e, _s, _src, _o, { entry, shape, source, overridden }) => {
    const task = await entry.resolve(stackFor([{ name: 'app', image: shape.image }]), source);
    const covered = new Set(overridden ? ['app'] : []);
    const expected = source.provider ? shape.error.state : shape.error.noState;
    if (overridden || expected === null) {
      expect(() => assertEcsTaskImagesResolvable(task, covered)).not.toThrow();
    } else {
      expect(() => assertEcsTaskImagesResolvable(task, covered)).toThrow(expected);
    }
  });

  it.each(ENTRIES.flatMap((e) => SOURCES.map((s) => [e.name, s.name, e, s] as const)))(
    '%s / %s: an unresolvable sidecar the override does not cover still refuses',
    async (_e, _s, entry, source) => {
      const task = await entry.resolve(
        stackFor([
          { name: 'app', image: fromEcrRepositoryJoin('Repo') },
          { name: 'sidecar', image: { 'Fn::If': ['Cond', 'a', 'b'] }, essential: false },
        ]),
        source
      );
      expect(() => assertEcsTaskImagesResolvable(task, new Set(['app']))).toThrow(
        /Container .*sidecar.* has an unparseable Image property/
      );
    }
  );

  it.each([
    ['base lacks the repository, the container record has it', false, true],
    ['base has the repository, the container record lacks it', true, false],
  ] as const)(
    'mixed mode: the image follows the stack-level record (%s)',
    async (_n, baseHasRepo, ownHasRepo) => {
      const repoRecord = {
        Repo: {
          physicalId: 'repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: { Arn: 'arn:aws:ecr:us-east-1:123456789012:repository/repo' },
          dependencies: [],
        },
      };
      const base = provider(record({ realSideLogicalIds: [], ...(baseHasRepo && { resources: repoRecord }) }));
      const own = provider(record({ realSideLogicalIds: [], ...(ownHasRepo && { resources: repoRecord }) }));
      const stack = stackFor([{ name: 'app', image: fromEcrRepositoryJoin('Repo') }]);
      const built = await runTask.buildEcsImageResolutionContext(
        stack,
        base as never,
        { region: 'us-east-1' } as never,
        (() => own) as never
      );
      // The container's own record, as mixed routing puts it for a container
      // routed apart; the image must still follow the stack-level record.
      const ownResources = (await (own as { load: () => Promise<{ resources: object }> }).load())
        .resources;
      const context = { ...built, containerStates: { app: { stateResources: ownResources } } };
      expect(Object.hasOwn(context.containerStates.app.stateResources, 'Repo')).toBe(ownHasRepo);
      expect(Object.hasOwn(built?.stateResources ?? {}, 'Repo')).toBe(baseHasRepo);
      const task = resolveEcsTaskTarget('S:TD', [stack], context as never);
      if (baseHasRepo) {
        expect(task.containers[0]!.image.kind).toBe('ecr');
      } else {
        expect(() => assertEcsTaskImagesResolvable(task)).toThrow(NOT_DEPLOYED);
        expect(() => assertEcsTaskImagesResolvable(task, new Set(['app']))).not.toThrow();
      }
    }
  );
});

