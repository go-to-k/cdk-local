import type { StudioStore } from './studio-store.js';
import type { StudioDispatcher, StudioRunRequest, StudioRunResult } from './studio-dispatch.js';

export interface ReinvokeInput {
  invocationId: string;
  payload: unknown;
}

export interface ReinvokeDeps {
  store: StudioStore;
  dispatcher: StudioDispatcher;
}

const REINVOKABLE_KINDS = new Set<string>(['lambda', 'agentcore']);

export async function reinvoke(input: ReinvokeInput, deps: ReinvokeDeps): Promise<StudioRunResult> {
  const original = deps.store.invocation(input.invocationId);
  if (!original) {
    throw new Error(
      `No recorded invocation '${input.invocationId}' to re-invoke (it may have aged out of the history window).`
    );
  }
  if (!REINVOKABLE_KINDS.has(original.kind)) {
    throw new Error(
      `Re-invoke from the timeline is server-side only for Lambda / AgentCore targets; ` +
        `re-send a '${original.kind}' request with the request composer instead.`
    );
  }
  const req: StudioRunRequest = {
    targetId: original.target,
    kind: original.kind,
    event: input.payload,
    reinvokeOf: input.invocationId,
  };
  return deps.dispatcher.run(req);
}
