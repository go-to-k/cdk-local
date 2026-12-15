#!/usr/bin/env node
// A minimal host CLI embedding cdk-local, as cdkd does: `invoke` plus a
// host-owned `--from-state` whose provider is marked side-aware
// (withSideAwareStateProvider). Its "state" is one JSON file per copy in
// $HOST_STATE_DIR: real.json / emulator.json / none.json (outside AWS
// Emulator), each `{ "<stack>": <LocalStateRecord> }`. A missing file or
// stack is a miss, returned without a warning, as the contract asks.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = process.env.CDK_LOCAL_REPO;
const dir = process.env.HOST_STATE_DIR;
if (!repo || !dir) throw new Error('CDK_LOCAL_REPO and HOST_STATE_DIR must be set');
const require = createRequire(join(repo, 'package.json'));
const { Command } = await import(pathToFileURL(require.resolve('commander')).href);
const { createLocalInvokeCommand, withSideAwareStateProvider } = await import(
  pathToFileURL(join(repo, 'dist', 'index.js')).href
);

const provider = (side) => ({
  label: '--from-state',
  async load(stackName) {
    const file = join(dir, `${side ?? 'none'}.json`);
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, 'utf8'))[stackName];
  },
  async buildCrossStackResolver() {
    return undefined;
  },
  dispose() {},
});

const extraStateProviders = {
  fromState: withSideAwareStateProvider((_options, behavior) => provider(behavior.side), {
    destroyHint: 'host destroy --aws-emulator',
  }),
};
const program = new Command('host');
const invoke = createLocalInvokeCommand({ extraStateProviders });
invoke.option('--from-state', 'read the host state (JSON files in $HOST_STATE_DIR)');
program.addCommand(invoke);
await program.parseAsync(process.argv);
