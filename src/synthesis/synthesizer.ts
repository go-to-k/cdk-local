import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssemblyReader, type StackInfo, type AssemblyReadOptions } from './assembly-reader.js';
import { getLogger } from '../utils/logger.js';

export interface SynthesisOptions {
  app: string;
  output?: string;
  profile?: string;
  region?: string;
  context?: Record<string, string>;
}

export interface SynthesisResult {
  stacks: StackInfo[];
  /** Call after every synthesis, reloads included, before reading state or starting anything. */
  checkSelectedStacks?: (stackNames: readonly string[]) => void;
}

/**
 * Must write to `opts.output`, accept an assembly dir as `app`, and set `assetOutdir` and
 * `assetManifestPath` on stacks with assets.
 */
export interface CdkAppSynthesizer {
  synthesize(opts: SynthesisOptions): Promise<SynthesisResult>;
}

export class Synthesizer {
  async synthesize(opts: SynthesisOptions): Promise<SynthesisResult> {
    const reader = new AssemblyReader();

    const appPath = resolve(opts.app);
    if (existsSync(appPath) && statSync(appPath).isDirectory()) {
      getLogger().debug(`Using pre-synthesized cloud assembly at ${appPath}`);
      const stacks = await reader.readFromDirectory(appPath);
      return { stacks };
    }

    const readOpts: AssemblyReadOptions = {};
    if (opts.output !== undefined) {
      readOpts.outdir = opts.output;
    }
    const env: Record<string, string | undefined> = {};
    if (opts.profile !== undefined) {
      env['AWS_PROFILE'] = opts.profile;
      readOpts.profile = opts.profile;
    }
    if (opts.region !== undefined) {
      env['AWS_REGION'] = opts.region;
      env['CDK_DEFAULT_REGION'] = opts.region;
      readOpts.region = opts.region;
    }
    if (Object.keys(env).length > 0) {
      readOpts.env = env;
    }
    if (opts.context !== undefined && Object.keys(opts.context).length > 0) {
      readOpts.context = opts.context;
    }
    const stacks = await reader.read(opts.app, readOpts);
    return { stacks };
  }
}
