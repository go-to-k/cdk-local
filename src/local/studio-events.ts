import { EventEmitter } from 'node:events';

export type StudioTargetKind =
  | 'lambda'
  | 'api'
  | 'alb'
  | 'ecs'
  | 'ecs-task'
  | 'cloudfront'
  | 'agentcore'
  | 'agentcore-ws';

export interface StudioInvocationEvent {
  id: string;
  ts: number;
  target: string;
  kind: StudioTargetKind;
  label: string;
  request?: unknown;
  response?: unknown;
  status?: number;
  durationMs?: number;
  reinvokeOf?: string;
}

export interface StudioLogEvent {
  ts: number;
  containerId: string;
  target: string;
  line: string;
  stream?: 'stdout' | 'stderr';
}

export interface StudioServeEvent {
  ts: number;
  target: string;
  kind: StudioTargetKind;
  status: 'starting' | 'running' | 'stopped' | 'error';
  endpoints?: string[];
  hostUrl?: string;
  pid?: number;
  message?: string;
}

interface StudioEventMap {
  invocation: [StudioInvocationEvent];
  log: [StudioLogEvent];
  serve: [StudioServeEvent];
}

export class StudioEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  emit<E extends keyof StudioEventMap>(event: E, ...args: StudioEventMap[E]): void {
    this.emitter.emit(event, ...args);
  }

  on<E extends keyof StudioEventMap>(
    event: E,
    listener: (...args: StudioEventMap[E]) => void
  ): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  off<E extends keyof StudioEventMap>(
    event: E,
    listener: (...args: StudioEventMap[E]) => void
  ): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  listenerCount<E extends keyof StudioEventMap>(event: E): number {
    return this.emitter.listenerCount(event);
  }
}
