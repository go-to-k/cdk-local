import { Command, Option } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { displayStackName } from '../../utils/ident-display.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import { withNestedStacks } from '../../synthesis/nested-stacks.js';
import { resolveApp } from '../config-loader.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import {
  countTargets,
  listTargets,
  type TargetEntry,
  type TargetListing,
} from '../../local/target-lister.js';

interface LocalListOptions {
  app?: string;
  output: string;
  verbose: boolean;
  profile?: string;
  roleArn?: string;
  context?: string[];
  region?: string;
  long: boolean;
}

export interface CreateLocalListCommandOptions {
  embedConfig?: CdkLocalEmbedConfig;
}

async function localListCommand(options: LocalListOptions): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  await applyRoleArnIfSet({
    roleArn: options.roleArn,
    region: undefined,
    profile: options.profile,
  });

  const appCmd = resolveApp(options.app);
  if (!appCmd) {
    throw new Error(
      `No CDK app specified. Pass --app, set ${getEmbedConfig().envPrefix}_APP, or add "app" to cdk.json.`
    );
  }

  // Status goes to stderr: `list` stdout must contain only the target list.
  process.stderr.write('Synthesizing CDK app...\n');
  const synthesizer = withNestedStacks(new Synthesizer());
  const context = parseContextOptions(options.context);
  const synthOpts: SynthesisOptions = {
    app: appCmd,
    output: options.output,
    ...(options.profile && { profile: options.profile }),
    ...(Object.keys(context).length > 0 && { context }),
  };
  const { stacks } = await synthesizer.synthesize(synthOpts);

  const listing = listTargets(stacks);
  process.stdout.write(
    `${formatTargetListing(listing, getEmbedConfig().cliName, { long: options.long })}\n`
  );
}

export interface FormatTargetListingOptions {
  long?: boolean;
}

export function formatTargetListing(
  listing: TargetListing,
  cliName: string,
  options: FormatTargetListingOptions = {}
): string {
  if (countTargets(listing) === 0) {
    return `No runnable targets (Lambda functions, APIs, ECS services / tasks, AgentCore Runtimes, load balancers, CloudFront distributions, Lambda web functions, Lambda MicroVM images) found in this CDK app.`;
  }

  const long = options.long ?? false;
  const sections: string[][] = [
    formatSection('Lambda Functions', `${cliName} invoke <target>`, listing.lambdas, long),
    formatSection('APIs', `${cliName} start-api [target...]`, listing.apis, long),
    formatSection(
      'ECS Services',
      `${cliName} start-service <target...>`,
      listing.ecsServices,
      long
    ),
    formatSection(
      'ECS Task Definitions',
      `${cliName} run-task <target>`,
      listing.ecsTaskDefinitions,
      long
    ),
    formatSection(
      'AgentCore Runtimes',
      `${cliName} invoke-agentcore <target>`,
      listing.agentCoreRuntimes,
      long
    ),
    formatSection(
      'Application Load Balancers',
      `${cliName} start-alb <target...>`,
      listing.loadBalancers,
      long
    ),
    formatSection(
      'CloudFront Distributions',
      `${cliName} start-cloudfront <target>`,
      listing.cloudFrontDistributions,
      long
    ),
    formatSection(
      'Lambda Web Functions',
      `${cliName} start-web-function <target>`,
      listing.webFunctions,
      long
    ),
    formatSection(
      'Lambda MicroVM Images',
      `${cliName} start-microvm <target>`,
      listing.microvmImages,
      long
    ),
  ];

  return (
    '\n' +
    sections
      .filter((lines) => lines.length > 0)
      .map((lines) => lines.join('\n'))
      .join('\n\n')
  );
}

function formatSection(
  title: string,
  command: string,
  entries: TargetEntry[],
  long: boolean
): string[] {
  if (entries.length === 0) return [];
  const lines = [`${title}  ->  ${command}`];
  for (const entry of entries) {
    const primary = entry.displayPath ?? entry.qualifiedId;
    const shown = displayStackName(primary);
    lines.push(entry.kind ? `  ${shown}  (${entry.kind})` : `  ${shown}`);
    if (long && entry.displayPath) {
      lines.push(`      ${displayStackName(entry.qualifiedId)}`);
    }
  }
  return lines;
}

export function createLocalListCommand(opts: CreateLocalListCommandOptions = {}): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('list')
    .alias('ls')
    .description(
      'List the runnable targets in the synthesized CDK app, grouped by the command that runs them: ' +
        'Lambda functions (invoke), API Gateway REST v1 / HTTP v2 / Function URL / WebSocket surfaces ' +
        '(start-api), ECS services (start-service), ECS task definitions (run-task), AgentCore ' +
        'Runtimes (invoke-agentcore), Application Load Balancers (start-alb), and CloudFront ' +
        'distributions (start-cloudfront). Each target is ' +
        'shown by its CDK display path; pass -l to also print the stack-qualified logical ID. Tip: you ' +
        'usually do not need to copy these — just run the command (e.g. `invoke`) with no target in a ' +
        'terminal and pick from the list.'
    )
    .action(
      withErrorHandling(async (options: LocalListOptions) => {
        await localListCommand(options);
      })
    );

  addListSpecificOptions(cmd);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

export function addListSpecificOptions(cmd: Command): Command {
  return cmd.addOption(
    new Option(
      '-l, --long',
      "Also print each target's stack-qualified logical ID (<Stack>:<LogicalId>) beneath it"
    ).default(false)
  );
}
