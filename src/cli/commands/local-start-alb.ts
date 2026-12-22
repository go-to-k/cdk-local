import { Command, Option } from 'commander';
import { withErrorHandling, LocalStartServiceError } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import { collectRepeated } from '../options.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { parseEcsTarget, type ParsedEcsTarget } from '../../local/ecs-task-resolver.js';
import { resolveLambdaTarget } from '../../local/lambda-resolver.js';
import { describeStacks, selectTargetStack } from '../stack-matcher.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../cdk-path.js';
import {
  resolveAlbFrontDoor,
  isApplicationLoadBalancer,
  type ResolvedListenerAction,
  type FrontDoorForwardTarget,
} from '../../local/elb-front-door-resolver.js';
import type { ExtraStateProviders } from './local-state-source.js';
import type { CdkAppSynthesizer } from '../../synthesis/synthesizer.js';
import { topLevelStacks } from '../../synthesis/nested-stacks.js';
import {
  addCommonEcsServiceOptions,
  addImageOverrideOptions,
  runEcsServiceEmulator,
  type EcsServiceEmulatorOptions,
  type EmulatorStrategy,
  type ServiceBoot,
  type PlannedAction,
  type PlannedForwardTarget,
  type PlannedFrontDoorListener,
} from './ecs-service-emulator.js';

export interface CreateLocalStartAlbCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  synthesizer?: CdkAppSynthesizer;
  embedConfig?: CdkLocalEmbedConfig;
}

export function parseLbPortOverrides(values: string[] | undefined): Record<number, number> {
  const out: Record<number, number> = {};
  for (const raw of values ?? []) {
    const m = /^(\d+)=(\d+)$/.exec(raw.trim());
    if (!m) {
      throw new LocalStartServiceError(
        `Invalid --lb-port '${raw}'. Expected <listenerPort>=<hostPort> (e.g. 80=8080).`
      );
    }
    const listenerPort = Number(m[1]);
    const hostPort = Number(m[2]);
    for (const [label, p] of [
      ['listener', listenerPort],
      ['host', hostPort],
    ] as const) {
      if (p < 1 || p > 65535) {
        throw new LocalStartServiceError(
          `Invalid --lb-port '${raw}': ${label} port must be 1-65535.`
        );
      }
    }
    out[listenerPort] = hostPort;
  }
  return out;
}

export interface AssumeHostOverrides {
  all?: string;
  byListenerPort: Record<number, string>;
}

const ASSUME_HOST_PATTERN =
  /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

export function parseAssumeHostOverrides(values: string[] | undefined): AssumeHostOverrides {
  const out: AssumeHostOverrides = { byListenerPort: {} };
  const usage =
    'Expected <host> or <listenerPort>=<host> (e.g. api.example.com or 443=api.example.com).';
  for (const raw of values ?? []) {
    const value = raw.trim();
    const eq = value.indexOf('=');
    const portPart = eq === -1 ? undefined : value.slice(0, eq);
    const host = eq === -1 ? value : value.slice(eq + 1);
    const hostPort = /:(\d+)$/.exec(host)?.[1];
    if (
      !ASSUME_HOST_PATTERN.test(host) ||
      (hostPort !== undefined && !(Number(hostPort) >= 1 && Number(hostPort) <= 65535))
    ) {
      throw new LocalStartServiceError(
        `Invalid --assume-host ${JSON.stringify(raw)}: ${host === '' ? 'the host is empty' : `${JSON.stringify(host)} is not a host name`}. ${usage}`
      );
    }
    if (portPart === undefined) {
      if (/^\d+$/.test(host)) {
        throw new LocalStartServiceError(
          `Invalid --assume-host ${JSON.stringify(raw)}: a bare number is not a host name ` +
            `(did you mean ${host}=<host>?). ${usage}`
        );
      }
      if (out.all !== undefined) {
        throw new LocalStartServiceError(
          `--assume-host was given two hosts for every listener (${out.all} and ${host}). ` +
            'Pass one, or name each listener as <listenerPort>=<host>.'
        );
      }
      out.all = host;
      continue;
    }
    const port = /^\d+$/.test(portPart) ? Number(portPart) : NaN;
    if (!(port >= 1 && port <= 65535)) {
      throw new LocalStartServiceError(
        `Invalid --assume-host ${JSON.stringify(raw)}: the listener port must be 1-65535. ${usage}`
      );
    }
    const prior = out.byListenerPort[port];
    if (prior !== undefined) {
      throw new LocalStartServiceError(
        `--assume-host was given two hosts for listener port ${port} (${prior} and ${host}).`
      );
    }
    out.byListenerPort[port] = host;
  }
  return out;
}

export function resolveAlbTarget(
  target: string,
  stacks: StackInfo[]
): { stack: StackInfo; albLogicalId: string } {
  if (stacks.length === 0) {
    throw new LocalStartServiceError('No stacks found in the synthesized assembly.');
  }
  const parsed = parseEcsTarget(target);
  const stack = pickStack(parsed, stacks, target);
  const resources = stack.template.Resources ?? {};

  if (parsed.isPath) {
    const index = buildCdkPathIndex(stack.template);
    const resolved = resolveCdkPathToLogicalIds(parsed.pathOrId, index);
    const albs = resolved.filter(({ logicalId }) => {
      const r = resources[logicalId];
      return r !== undefined && isApplicationLoadBalancer(r);
    });
    if (albs.length === 0) {
      throw notFound(target, stack, resources);
    }
    if (albs.length > 1) {
      throw new LocalStartServiceError(
        `Target '${target}' matches ${albs.length} load balancers in ${stack.stackName}: ` +
          `${albs.map((a) => a.logicalId).join(', ')}. Refine the path or use the stack:LogicalId form.`
      );
    }
    return { stack, albLogicalId: albs[0]!.logicalId };
  }

  const res = resources[parsed.pathOrId];
  if (!res || !isApplicationLoadBalancer(res)) {
    throw notFound(target, stack, resources);
  }
  return { stack, albLogicalId: parsed.pathOrId };
}

function pickStack(parsed: ParsedEcsTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new LocalStartServiceError(
        `Target '${target}' has no stack prefix, and the assembly contains ${topLevelStacks(stacks).length} stacks: ` +
          `${describeStacks(topLevelStacks(stacks))}. Pass it as 'Stack/Path' or 'Stack:LogicalId'.`
      );
    case 'not-found':
      throw new LocalStartServiceError(
        `No stack matches '${selection.pattern}'. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new LocalStartServiceError(
        `Multiple stacks match '${selection.pattern}': ${describeStacks(selection.matched)}. ` +
          "Refine the pattern, or use the stack's display path (path form)."
      );
  }
}

function notFound(
  target: string,
  stack: StackInfo,
  resources: Record<string, { Type: string }>
): LocalStartServiceError {
  const albs = Object.entries(resources)
    .filter(([, r]) => r.Type === 'AWS::ElasticLoadBalancingV2::LoadBalancer')
    .map(([logicalId]) => logicalId);
  const available =
    albs.length > 0
      ? ` Available load balancers in ${stack.stackName}: ${albs.join(', ')}.`
      : ` ${stack.stackName} declares no AWS::ElasticLoadBalancingV2::LoadBalancer resources.`;
  return new LocalStartServiceError(
    `Target '${target}' did not match an application Load Balancer in ${stack.stackName}.${available}`
  );
}

export function albStrategy(options: EcsServiceEmulatorOptions): EmulatorStrategy {
  const lbPortOverrides = parseLbPortOverrides(options.lbPort);
  const assumeHosts = parseAssumeHostOverrides(options.assumeHost);
  return {
    pickEntries: (stacks) => listTargets(stacks).loadBalancers,
    pickerMessage: 'Select one or more Application Load Balancers to run',
    pickerNoun: 'Application Load Balancers',
    onMissing: () =>
      new LocalStartServiceError(
        `${getEmbedConfig().cliName} start-alb requires at least one <target>. ` +
          "Pass one or more ALB paths like 'Stack/MyAlb', or run it in a TTY to pick interactively."
      ),
    resolveBoots: (stacks, chosenTargets) => {
      const warnings: string[] = [];
      const serviceTargets = new Set<string>();
      const listeners: PlannedFrontDoorListener[] = [];
      const claimedHostPorts = new Map<number, number>();

      for (const albTarget of chosenTargets) {
        const { stack, albLogicalId } = resolveAlbTarget(albTarget, stacks);
        const resolution = resolveAlbFrontDoor(stack, albLogicalId);
        warnings.push(...resolution.warnings);

        const qualifyTarget = (t: FrontDoorForwardTarget): PlannedForwardTarget => {
          if (t.kind === 'lambda') {
            const lambda = resolveLambdaTarget(`${stack.stackName}:${t.lambdaLogicalId}`, stacks);
            return {
              kind: 'lambda',
              lambda,
              targetGroupArn: `${stack.stackName}:${t.targetGroupLogicalId}`,
              multiValueHeaders: t.multiValueHeaders,
              weight: t.weight,
            };
          }
          const serviceTarget = `${stack.stackName}:${t.serviceLogicalId}`;
          serviceTargets.add(serviceTarget);
          return {
            kind: 'ecs',
            serviceTarget,
            targetContainerName: t.targetContainerName,
            targetContainerPort: t.targetContainerPort,
            weight: t.weight,
          };
        };

        const qualify = (action: ResolvedListenerAction): PlannedAction => {
          if (action.kind === 'forward') {
            return { kind: 'forward', targets: action.targets.map(qualifyTarget) };
          }
          if (action.kind === 'redirect') {
            return {
              kind: 'redirect',
              statusCode: action.statusCode,
              ...(action.protocol !== undefined && { protocol: action.protocol }),
              ...(action.host !== undefined && { host: action.host }),
              ...(action.port !== undefined && { port: action.port }),
              ...(action.path !== undefined && { path: action.path }),
              ...(action.query !== undefined && { query: action.query }),
            };
          }
          return {
            kind: 'fixed-response',
            statusCode: action.statusCode,
            ...(action.contentType !== undefined && { contentType: action.contentType }),
            ...(action.messageBody !== undefined && { messageBody: action.messageBody }),
          };
        };

        for (const listener of resolution.listeners) {
          const hostPort = lbPortOverrides[listener.listenerPort] ?? listener.listenerPort;
          const claimedBy = claimedHostPorts.get(hostPort);
          if (claimedBy !== undefined) {
            warnings.push(
              `Listener port ${listener.listenerPort} would bind host port ${hostPort}, already ` +
                `claimed by listener port ${claimedBy}; the local front-door fronts only the ` +
                'first. Use --lb-port to remap one of them.'
            );
            continue;
          }
          claimedHostPorts.set(hostPort, listener.listenerPort);
          const assumeHost = assumeHosts.byListenerPort[listener.listenerPort] ?? assumeHosts.all;
          listeners.push({
            listenerPort: listener.listenerPort,
            hostPort,
            protocol: listener.listenerProtocol,
            ...(assumeHost !== undefined && { assumeHost }),
            ...(listener.defaultAction ? { defaultAction: qualify(listener.defaultAction) } : {}),
            ...(listener.defaultAuthGuard ? { defaultAuthGuard: listener.defaultAuthGuard } : {}),
            rules: listener.rules.map((r) => ({
              priority: r.priority,
              pathPatterns: r.pathPatterns,
              hostPatterns: r.hostPatterns,
              httpHeaderConditions: r.httpHeaderConditions,
              httpRequestMethods: r.httpRequestMethods,
              queryStringConditions: r.queryStringConditions,
              sourceIpCidrs: r.sourceIpCidrs,
              action: qualify(r.action),
              ...(r.authGuard ? { authGuard: r.authGuard } : {}),
            })),
          });
        }
      }

      const boots: ServiceBoot[] = [...serviceTargets].map((target) => ({ target }));

      const resolvedPorts = new Set(listeners.map((l) => l.listenerPort));
      for (const portStr of Object.keys(lbPortOverrides)) {
        const port = Number(portStr);
        if (!resolvedPorts.has(port)) {
          warnings.push(
            `--lb-port override for listener port ${port} matched no ALB listener resolved for ` +
              'the named target(s); it was ignored.'
          );
        }
      }

      for (const portStr of Object.keys(assumeHosts.byListenerPort)) {
        const port = Number(portStr);
        if (!resolvedPorts.has(port)) {
          warnings.push(
            `--assume-host for listener port ${port} matched no ALB listener resolved for ` +
              'the named target(s); it was ignored.'
          );
        }
      }

      return {
        boots,
        ...(listeners.length > 0 ? { frontDoor: { listeners } } : {}),
        warnings,
      };
    },
    lbPortOverrides,
    suppressLoadBalancerWarning: true,
    supportsWatch: true,
  };
}

export function createLocalStartAlbCommand(opts: CreateLocalStartAlbCommandOptions = {}): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('start-alb')
    .description(
      'Run an Application Load Balancer locally: name the ALB, and cdk-local boots the ECS ' +
        'service(s) behind its listeners and stands up a local front-door on each listener port ' +
        'that round-robins across the running replicas and routes its listener rules across the ' +
        'backing services — a stable host endpoint, like behind a real load balancer. The ' +
        'symmetric ALB counterpart of `start-api`. Each <target> accepts a CDK display path ' +
        '(MyStack/MyAlb) or stack-qualified logical ID; single-stack apps may omit the stack ' +
        'prefix. Supports HTTP and HTTPS listeners — by default a cloud-HTTPS listener is ' +
        'served over plain HTTP locally (with X-Forwarded-Proto: https preserved). Pass --tls ' +
        '(or --tls-cert / --tls-key) to terminate TLS locally with a self-signed or ' +
        'user-supplied cert. All six ALB rule-condition fields are honored ' +
        '(path-pattern / host-header / http-header / http-request-method / query-string / ' +
        'source-ip); forward (single and weighted), redirect, and fixed-response actions; and ' +
        'ECS or Lambda targets (a Lambda target group is invoked locally via the Lambda RIE). ' +
        'authenticate-cognito / authenticate-oidc actions enforce a local Bearer-JWT check ' +
        '(or AWSELBAuthSessionCookie pass-through) against the same JWKS / OIDC discovery URL ' +
        'the deployed ALB would; use --bearer-token <jwt> to inject a default token or ' +
        '--no-verify-auth to disable the guard. Omit <targets> in an interactive terminal to ' +
        'multi-select the load balancers from a list.'
    )
    .argument(
      '[targets...]',
      'One or more CDK display paths or stack-qualified logical IDs of the AWS::ElasticLoadBalancingV2::LoadBalancer resources to run (omit to multi-select interactively in a TTY)'
    )
    .action(
      withErrorHandling(async (targets: string[], options: EcsServiceEmulatorOptions) => {
        await runEcsServiceEmulator(
          targets,
          options,
          albStrategy(options),
          opts.extraStateProviders,
          opts.synthesizer
        );
      })
    );

  addAlbSpecificOptions(cmd);
  return addCommonEcsServiceOptions(cmd);
}

export function addAlbSpecificOptions(cmd: Command): Command {
  addImageOverrideOptions(cmd);
  return cmd
    .addOption(
      new Option(
        '--lb-port <listenerPort=hostPort>',
        'Bind the local front-door on a specific host port (e.g. 80=8080); repeatable. ' +
          'Default: host port == ALB listener port. Use this on macOS to remap a privileged ' +
          'listener port (< 1024) to a non-privileged host port.'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--assume-host <host>',
        'Treat every inbound request as if it carried this Host: host-header rule conditions ' +
          'see <host>, and the target (ECS replica or Lambda) receives it as the Host header, as ' +
          'behind the deployed ALB on its own domain name. Use it to reach a listener rule that ' +
          'matches only a production host name (host-header: api.example.com) from a browser ' +
          'or a client that sends Host: localhost. <listenerPort>=<host> (e.g. 443=api.example.com) ' +
          'applies to one listener and wins over a bare <host>; repeatable. Other rule conditions ' +
          'are unaffected, and a redirect action keeps the request Host so the browser stays on ' +
          'the local front-door. Default: the request Host is used as sent.'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--tls',
        'Terminate TLS locally for cloud-HTTPS listeners. Default: a cloud-HTTPS listener is ' +
          'served over plain HTTP locally (X-Forwarded-Proto: https is preserved so the upstream ' +
          'app still sees the deployed listener protocol). Implied by --tls-cert / --tls-key. ' +
          'Use this when local-dev cookies need Secure / SameSite=None, when the upstream app ' +
          'inspects TLS metadata, or for mTLS / SNI testing — otherwise plain HTTP is friendlier ' +
          '(no self-signed cert warnings in curl / browser).'
      )
    )
    .addOption(
      new Option(
        '--tls-cert <path>',
        'PEM-encoded server certificate for HTTPS front-door listeners. Implies --tls. Must be ' +
          'set together with --tls-key. Pass --tls alone (without --tls-cert / --tls-key) to ' +
          'auto-generate a self-signed cert (cached under $XDG_CACHE_HOME/cdk-local/alb-https/, ' +
          'default ~/.cache/cdk-local/alb-https/); requires openssl on PATH. The deployed ' +
          'Listener Certificates[] are NOT fetched (ACM private keys are not retrievable by ' +
          'design). The auto-generated cert lists DNS:localhost,IP:127.0.0.1 as SubjectAltName, ' +
          'so a client validating a non-loopback --container-host will fail the SAN check — pass ' +
          '--tls-cert / --tls-key with a SAN covering that host instead.'
      )
    )
    .addOption(
      new Option(
        '--tls-key <path>',
        'PEM-encoded server private key matching --tls-cert. Implies --tls. Must be set ' +
          'together with --tls-cert.'
      )
    )
    .addOption(
      new Option(
        '--no-verify-auth',
        'Disable local enforcement of authenticate-cognito / authenticate-oidc actions. Every ' +
          'request is served as if the auth check passed. Useful for local dev where you do not ' +
          'want to mint a Bearer token at all.'
      )
    )
    .addOption(
      new Option(
        '--bearer-token <jwt>',
        'Default Bearer JWT this command INJECTS only when an inbound request has none ' +
          '(the default-when-missing role) — `cdkl start-alb` is the local ALB front-door ' +
          'RECEIVING outside-in requests, so this token is the fallback the front-door slots ' +
          'in as Authorization: Bearer <jwt> if the caller did not already supply one. ' +
          'Verified against the same JWKS / OIDC discovery URL the deployed ALB would ' +
          '(signature + iss + aud + exp). Cookie pass-through (AWSELBAuthSessionCookie-*) ' +
          'also bypasses the guard. ' +
          'Contrast with `cdkl invoke-agentcore --bearer-token`, where the role is reversed — ' +
          'that command is the outbound client and ALWAYS presents this token (the supplier).'
      )
    )
    .addOption(
      new Option(
        '--watch',
        'Hot-reload: re-synth + per-replica reload of every ECS service behind the ALB when ' +
          'the CDK source changes (honors cdk.json watch.include/exclude; cdk.out, ' +
          'cdk.context.json, node_modules, .git are always excluded). A per-firing classifier picks the ' +
          'per-replica primitive: source-only edits on interpreted-language handlers ' +
          '(Node/Python/Ruby/shell) take a bind-mount FAST PATH (`docker cp` the new source ' +
          'into each replica + restart it; no rebuild, its front-door pool entry is drained ' +
          'and re-published once it listens again). Dockerfile / dependency manifest / ' +
          'compiled-language source / ambiguous edits fall through to the rebuild rolling ' +
          'primitive — boot a shadow under a bumped generation suffix, wait for its ' +
          'container port to accept a TCP connection, atomically register it in the ' +
          'front-door pool, then drop the old entry and retire the old container. Either ' +
          'path rolls one replica at a time, so a continuous external request stream against ' +
          'the listener port sees zero connection refusals across the reload. The host ' +
          'front-door (TLS, JWKS cache, Lambda-target containers, listener sockets) stays ' +
          'up across the reload. Lambda target groups behind the ALB are a no-op on reload ' +
          '(the warm RIE container keeps its boot-time image). Off by default; existing ' +
          'replica(s) keep serving when synth fails mid-reload.'
      ).default(false)
    );
}
