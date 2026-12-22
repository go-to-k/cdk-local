/// <reference types="node" />

import { afterAll, expect, vi } from 'vite-plus/test';
import {
  installTerminateGuard,
  pruneForeignSignalListeners,
  resolveRealExit,
} from './setup-helpers.js';

// The proxy env is read live: a dev machine's HTTPS_PROXY would break exact-equality assertions.
for (const key of [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
]) {
  delete process.env[key];
}

const originalViFn = vi.fn.bind(vi);
type MockableImplementation =
  | ((this: unknown, ...args: any[]) => any)
  | (new (...args: any[]) => any);

const isConstructable = (
  fn: MockableImplementation
): fn is new (...args: any[]) => any => {
  try {
    Reflect.construct(function () {}, [], fn);
    return true;
  } catch {
    return false;
  }
};

const wrapConstructableImplementation = (
  implementation: MockableImplementation
): MockableImplementation => {
  if (isConstructable(implementation)) {
    return implementation;
  }

  return function (this: unknown, ...args: unknown[]) {
    return implementation.apply(this, args);
  };
};

const wrapMockImplementationSetters = <T extends ReturnType<typeof originalViFn>>(mock: T): T => {
  const mockImplementation = mock.mockImplementation.bind(mock);
  type MockImplementationArg = Parameters<typeof mockImplementation>[0];
  mock.mockImplementation = ((implementation: MockImplementationArg) =>
    mockImplementation(
      wrapConstructableImplementation(implementation) as MockImplementationArg
    )) as T['mockImplementation'];

  const mockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  type MockImplementationOnceArg = Parameters<typeof mockImplementationOnce>[0];
  mock.mockImplementationOnce = ((implementation: MockImplementationOnceArg) =>
    mockImplementationOnce(
      wrapConstructableImplementation(implementation) as MockImplementationOnceArg
    )) as T['mockImplementationOnce'];

  return mock;
};

vi.fn = ((implementation?: MockableImplementation) => {
  if (typeof implementation === 'function' && !isConstructable(implementation)) {
    return wrapMockImplementationSetters(
      originalViFn(wrapConstructableImplementation(implementation) as never)
    );
  }

  return wrapMockImplementationSetters(originalViFn(implementation as never));
}) as typeof vi.fn;

const workerGlobals = globalThis as Record<string, unknown>;
const realProcessExit = resolveRealExit(workerGlobals, process);

// A no-op exit keeps async CLI actions from leaking unhandled rejections, which fail the run on
// Node 24.
(process as unknown as { exit: (code?: number) => never }).exit = ((_code?: number): never => {
  return undefined as never;
}) as never;

const fastTerminate = installTerminateGuard(workerGlobals, process, realProcessExit);

/** A keep-alive socket left in undici's global fetch pool can crash the forked worker at teardown. */
const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

interface UndiciDispatcher {
  destroy(): Promise<void>;
  constructor: new () => UndiciDispatcher;
}

async function destroyUndiciPool(): Promise<void> {
  const slot = globalThis as Record<symbol, unknown>;
  const dispatcher = slot[UNDICI_GLOBAL_DISPATCHER] as UndiciDispatcher | undefined;
  if (!dispatcher || typeof dispatcher.destroy !== 'function') {
    return;
  }

  try {
    await dispatcher.destroy();
    slot[UNDICI_GLOBAL_DISPATCHER] = new dispatcher.constructor();
  } catch {
    // Best-effort: never fail a green suite over pool cleanup.
  }
}

async function assertNoLeakedChildProcesses(): Promise<void> {
  // Yield a macrotask first: an already-awaited child can stay listed for a tick after exiting.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const leaked = process.getActiveResourcesInfo().filter((r) => r === 'ProcessWrap').length;
  if (leaked === 0) {
    return;
  }

  const testPath = expect.getState().testPath ?? 'this test file';
  throw new Error(
    `${testPath} finished with ${leaked} child process(es) still running.\n` +
      'A unit test spawned a real subprocess and never waited for it. The usual ' +
      "cause is calling `parse()` on a real `createLocal*Command()`: Commander runs " +
      'the action, which shells out to `docker`. Wrap the command in ' +
      '`withoutAction()` from `tests/helpers/without-action.ts` to parse options ' +
      'without running the action, or await / kill the process the test starts. ' +
      'See issue go-to-k/cdk-local#402.'
  );
}

afterAll(async () => {
  pruneForeignSignalListeners(process, fastTerminate);

  await destroyUndiciPool();

  // Keep last, so the cleanup above runs even when this throws.
  await assertNoLeakedChildProcesses();
});
