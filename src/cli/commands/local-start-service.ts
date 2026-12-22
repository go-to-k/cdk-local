import { Command, Option } from 'commander';
import { withErrorHandling, LocalStartServiceError } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import { collectRepeated } from '../options.js';
import type { ExtraStateProviders } from './local-state-source.js';
import type { CdkAppSynthesizer } from '../../synthesis/synthesizer.js';
import {
  addCommonEcsServiceOptions,
  addImageOverrideOptions,
  runEcsServiceEmulator,
  type EcsServiceEmulatorOptions,
  type EmulatorStrategy,
} from './ecs-service-emulator.js';

export {
  resolveSharedSidecarCredentials,
  buildEcsImageResolutionContext,
  MAX_TASKS_SUBNET_RANGE_CAP,
} from './ecs-service-emulator.js';

export interface CreateLocalStartServiceCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  synthesizer?: CdkAppSynthesizer;
  embedConfig?: CdkLocalEmbedConfig;
}

export function serviceStrategy(): EmulatorStrategy {
  return {
    pickEntries: (stacks) => listTargets(stacks).ecsServices,
    pickerMessage: 'Select one or more ECS services to run',
    pickerNoun: 'ECS services',
    onMissing: () =>
      new LocalStartServiceError(
        `${getEmbedConfig().cliName} start-service requires at least one <target>. ` +
          "Pass one or more service paths like 'Stack/Orders' 'Stack/Frontend', " +
          'or run it in a TTY to pick interactively.'
      ),
    resolveBoots: (_stacks, chosenTargets) => ({
      boots: chosenTargets.map((target) => ({ target })),
      warnings: [],
    }),
    lbPortOverrides: {},
    supportsWatch: true,
  };
}

export function createLocalStartServiceCommand(
  opts: CreateLocalStartServiceCommandOptions = {}
): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('start-service')
    .description(
      'Run one or more AWS::ECS::Service resources locally as a long-running emulator. Spins up ' +
        'DesiredCount task replicas per service (clamped by --max-tasks) using the same per-task ' +
        `docker network + metadata sidecar pattern as \`${getEmbedConfig().cliName} run-task\`, then keeps each ` +
        'replica running and restarts it on exit per --restart-policy. ^C tears every replica + ' +
        'sidecar + network down. Each <target> accepts a CDK display path (MyStack/MyService) ' +
        'or stack-qualified logical ID (MyStack:MyServiceXYZ); single-stack apps may omit the ' +
        'stack prefix. When two or more <target>s are supplied, every service is booted into a ' +
        'shared Cloud Map / Service Connect registry so peer services discover each other via ' +
        'docker --add-host overlay. Omit <targets> in an interactive terminal to ' +
        `multi-select the services from a list. To put a local ALB front-door in front of an ` +
        `ALB-fronted service, use \`${getEmbedConfig().cliName} start-alb\` instead.`
    )
    .argument(
      '[targets...]',
      'One or more CDK display paths or stack-qualified logical IDs of the AWS::ECS::Service resources to run (omit to multi-select interactively in a TTY)'
    )
    .action(
      withErrorHandling(async (targets: string[], options: EcsServiceEmulatorOptions) => {
        await runEcsServiceEmulator(
          targets,
          options,
          serviceStrategy(),
          opts.extraStateProviders,
          opts.synthesizer
        );
      })
    );

  addStartServiceSpecificOptions(cmd);
  return addCommonEcsServiceOptions(cmd);
}

export function addStartServiceSpecificOptions(cmd: Command): Command {
  addImageOverrideOptions(cmd);
  return cmd
    .addOption(
      new Option(
        '--host-port <containerPort=hostPort>',
        'Publish a container port on a specific host port (e.g. 80=8080); repeatable. ' +
          'Default: host port == container port. Use this on macOS to map a privileged ' +
          'container port (< 1024) to a non-privileged host port and avoid the Docker ' +
          'Desktop admin-password prompt. (Single-replica services only — multi-replica ' +
          'services do not publish host ports.)'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--watch',
        'Hot-reload: re-synth + per-replica reload when the CDK source changes (honors ' +
          'cdk.json watch.include/exclude; cdk.out, cdk.context.json, node_modules, .git are always excluded). ' +
          'A per-firing classifier picks the per-replica primitive: source-only edits on ' +
          'interpreted-language handlers (Node/Python/Ruby/shell) take a bind-mount FAST PATH ' +
          '(`docker cp` the new source into each replica + restart it; no rebuild). ' +
          'Dockerfile / dependency manifest / compiled-language source / ambiguous edits fall ' +
          'through to the rebuild rolling primitive — boot a shadow under a bumped ' +
          'generation suffix, wait for its container port to accept a TCP connection, ' +
          'atomically swap Service-Connect / Cloud Map registrations, then retire the old ' +
          'container. Either path rolls one replica at a time, so peer services see zero ' +
          'connection refusals across the reload even on multi-replica services. Off by ' +
          'default; existing replica(s) keep serving when synth fails mid-reload.'
      ).default(false)
    );
}
