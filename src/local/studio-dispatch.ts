import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioEventBus, type StudioTargetKind } from './studio-events.js';
import { buildSharedChildArgs, type SharedChildConfig } from './studio-child-args.js';
import { buildPerRunArgs, resolveEnvVars, type OptionValues } from './studio-option-specs.js';
import { buildCatalogArgs, tokenizeRawArgs, type CatalogValues } from './studio-option-catalog.js';

const INVOKE_VERBS: Partial<Record<StudioTargetKind, string>> = {
  lambda: 'invoke',
  agentcore: 'invoke-agentcore',
};

export interface StudioRunRequest {
  targetId: string;
  kind: StudioTargetKind;
  event: unknown;
  options?: OptionValues;
  catalogArgs?: CatalogValues;
  rawArgs?: string;
  imageOverride?: string;
  imageOverrides?: Record<string, string>;
  reinvokeOf?: string;
}

export interface StudioRunResult {
  invocationId: string;
  ok: boolean;
  status: number;
  response?: unknown;
  raw?: string;
  error?: string;
  durationMs: number;
}

export interface StudioDispatchConfig extends SharedChildConfig {
  cliEntry: string;
  bus: StudioEventBus;
  cwd?: string;
  nodeBin?: string;
  spawnFn?: typeof nodeSpawn;
  clock?: () => number;
  idFactory?: () => string;
}

export interface StudioDispatcher {
  run: (req: StudioRunRequest) => Promise<StudioRunResult>;
}

let idCounter = 0;

export function createStudioDispatcher(config: StudioDispatchConfig): StudioDispatcher {
  const spawnFn = config.spawnFn ?? nodeSpawn;
  const nodeBin = config.nodeBin ?? process.execPath;
  const clock = config.clock ?? Date.now;
  const idFactory =
    config.idFactory ??
    (() => {
      idCounter += 1;
      return `inv-${clock()}-${idCounter}`;
    });

  async function run(req: StudioRunRequest): Promise<StudioRunResult> {
    const invocationId = idFactory();
    const startedAt = clock();

    const verb = INVOKE_VERBS[req.kind];
    if (verb === undefined) {
      const error = `'${req.kind}' targets are not single-shot invokes (served via start-* instead).`;
      config.bus.emit('invocation', {
        id: invocationId,
        ts: startedAt,
        target: req.targetId,
        kind: req.kind,
        label: 'invoke',
        request: req.event,
        response: error,
        status: 501,
        durationMs: clock() - startedAt,
      });
      return { invocationId, ok: false, status: 501, error, durationMs: clock() - startedAt };
    }

    config.bus.emit('invocation', {
      id: invocationId,
      ts: startedAt,
      target: req.targetId,
      kind: req.kind,
      label: 'invoke',
      request: req.event,
      ...(req.reinvokeOf ? { reinvokeOf: req.reinvokeOf } : {}),
    });

    let dir: string | undefined;
    try {
      dir = mkdtempSync(join(tmpdir(), 'cdkl-studio-run-'));
      const eventFile = join(dir, 'event.json');
      writeFileSync(eventFile, JSON.stringify(req.event ?? {}));

      const responseFilePath = req.kind === 'lambda' ? join(dir, 'response.json') : undefined;

      const args = [
        verb,
        req.targetId,
        '--event',
        eventFile,
        ...buildSharedChildArgs(config, { preferAssembly: true }),
        ...buildPerRunArgs(req.kind, req.options),
        ...buildCatalogArgs(req.kind, req.catalogArgs),
        ...(responseFilePath ? ['--response-file', responseFilePath] : []),
      ];

      const envVars = resolveEnvVars(req.kind, req.options);
      if (envVars) {
        const envFile = join(dir, 'env-vars.json');
        writeFileSync(envFile, JSON.stringify(envVars));
        args.push('--env-vars', envFile);
      }

      // Raw args must stay last: Commander takes the last value of a scalar flag.
      args.push(...tokenizeRawArgs(req.rawArgs));

      const { code, stdout, stderr } = await runChild(
        spawnFn,
        nodeBin,
        [config.cliEntry, ...args],
        config.cwd ?? process.cwd(),
        invocationId,
        req.targetId,
        config.bus,
        clock
      );

      const durationMs = clock() - startedAt;
      const ok = code === 0;
      const failure = stderr.trim() || `cdkl ${verb} exited ${code}`;

      let fileResponse: string | undefined;
      if (responseFilePath) {
        try {
          const content = readFileSync(responseFilePath, 'utf8');
          if (content.length > 0) fileResponse = content;
        } catch {
          // No file — fall back to stdout parsing.
        }
      }

      const { response, raw, stdoutLogLines } = extractResponse(
        req.kind,
        stdout,
        ok,
        failure,
        fileResponse
      );

      stdoutLogLines.forEach((line) => {
        config.bus.emit('log', {
          ts: clock(),
          containerId: invocationId,
          target: req.targetId,
          line,
          stream: 'stdout',
        });
      });

      const status = ok ? 200 : 500;

      config.bus.emit('invocation', {
        id: invocationId,
        ts: startedAt,
        target: req.targetId,
        kind: req.kind,
        label: 'invoke',
        request: req.event,
        response,
        status,
        durationMs,
        ...(req.reinvokeOf ? { reinvokeOf: req.reinvokeOf } : {}),
      });

      const result: StudioRunResult = { invocationId, ok, status, durationMs };
      if (raw) result.raw = raw;
      if (response !== undefined) result.response = response;
      if (!ok) result.error = failure;
      return result;
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }

  return { run };
}

interface ChildOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runChild(
  spawnFn: typeof nodeSpawn,
  nodeBin: string,
  argv: string[],
  cwd: string,
  invocationId: string,
  target: string,
  bus: StudioEventBus,
  clock: () => number
): Promise<ChildOutcome> {
  return new Promise<ChildOutcome>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      // stdout is the response (all of it for agentcore): keep CDKL_LOG_STREAM pinned and
      // CDKL_PREFIX_CONTAINER_OUTPUT removed.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CDKL_LOG_LEVEL: 'warn',
        CDKL_LOG_STREAM: 'stderr',
      };
      delete env['CDKL_PREFIX_CONTAINER_OUTPUT'];
      child = spawnFn(nodeBin, argv, { cwd, env });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let stdout = '';
    let stderr = '';
    let lineBuf = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      lineBuf += chunk;
      let nl = lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        if (line.length > 0) {
          bus.emit('log', {
            ts: clock(),
            containerId: invocationId,
            target,
            line,
            stream: 'stderr',
          });
        }
        nl = lineBuf.indexOf('\n');
      }
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (lineBuf.length > 0) {
        bus.emit('log', {
          ts: clock(),
          containerId: invocationId,
          target,
          line: lineBuf,
          stream: 'stderr',
        });
      }
      resolve({ code, stdout, stderr });
    });
  });
}

interface ExtractedResponse {
  response: unknown;
  raw: string;
  stdoutLogLines: string[];
}

function extractResponse(
  kind: StudioTargetKind,
  stdout: string,
  ok: boolean,
  failure: string,
  fileResponse?: string
): ExtractedResponse {
  if (kind === 'agentcore') {
    const text = stdout.trim();
    if (!ok) return { response: failure, raw: '', stdoutLogLines: [] };
    const parsed = tryParseJson(text);
    return { response: parsed.ok ? parsed.value : text, raw: text, stdoutLogLines: [] };
  }

  const stdoutLines = stdout
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trimEnd())
    .filter((l) => l.trim().length > 0);

  if (!ok) {
    return { response: failure, raw: '', stdoutLogLines: stdoutLines };
  }

  // Prefer the response file: a trailing stdout log line can itself be valid JSON.
  if (fileResponse !== undefined) {
    const trimmed = fileResponse.trim();
    const parsed = tryParseJson(trimmed);
    const stdoutLogLines = stdoutLines.filter((l) => l.trim() !== trimmed);
    return { response: parsed.ok ? parsed.value : fileResponse, raw: fileResponse, stdoutLogLines };
  }

  // A container log line can flush after the response, so take the last line that parses as JSON.
  let responseIdx = -1;
  let response: unknown;
  for (let i = stdoutLines.length - 1; i >= 0; i -= 1) {
    const parsed = tryParseJson(stdoutLines[i] ?? '');
    if (parsed.ok) {
      responseIdx = i;
      response = parsed.value;
      break;
    }
  }
  if (responseIdx === -1 && stdoutLines.length > 0) {
    responseIdx = stdoutLines.length - 1;
    response = stdoutLines[responseIdx];
  }

  const raw = responseIdx >= 0 ? (stdoutLines[responseIdx] ?? '') : '';
  const stdoutLogLines = stdoutLines.filter((_, i) => i !== responseIdx);
  return { response, raw, stdoutLogLines };
}

function tryParseJson(raw: string): { ok: boolean; value: unknown } {
  if (raw === '') return { ok: false, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, value: undefined };
  }
}
