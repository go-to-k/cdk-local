import { describe, it, expect, afterEach } from 'vite-plus/test';
import { createStudioHarness, type StudioHarness } from './studio-ui-harness.js';

let harness: StudioHarness;

afterEach(() => {
  harness?.close();
});

class FakeES {
  static last: FakeES | undefined;
  listeners: Record<string, Array<(e: { data?: string }) => void>> = {};
  closed = false;
  constructor(public url: string) {
    FakeES.last = this;
  }
  addEventListener(type: string, fn: (e: { data?: string }) => void): void {
    (this.listeners[type] ||= []).push(fn);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data?: string): void {
    (this.listeners[type] || []).forEach((fn) => fn({ data }));
  }
}

function bootHarness(): { connect: () => void; win: Record<string, unknown> } {
  harness = createStudioHarness({ epilogue: 'window.__connect = connect;' });
  const win = harness.window as unknown as Record<string, unknown>;
  FakeES.last = undefined;
  win.EventSource = FakeES;
  return { connect: win.__connect as () => void, win };
}

function connText(): string {
  return harness.document.getElementById('conn')!.textContent ?? '';
}

describe('studio UI connection liveness', () => {
  it('goes live on the first hello and stays live on a same-instance ping', () => {
    const { connect } = bootHarness();
    connect();
    const es = FakeES.last!;
    es.emit('hello', JSON.stringify({ instanceId: 'A' }));
    expect(connText()).toBe('● live');
    es.emit('error');
    expect(connText()).toBe('● disconnected');
    es.emit('ping');
    expect(connText()).toBe('● live');
  });

  it('disconnects (latched) when a reconnect lands on a DIFFERENT instance', () => {
    const { connect } = bootHarness();
    connect();
    const es = FakeES.last!;
    es.emit('hello', JSON.stringify({ instanceId: 'A' }));
    expect(connText()).toBe('● live');

    es.emit('hello', JSON.stringify({ instanceId: 'B' }));
    expect(connText()).toBe('● disconnected');
    expect(es.closed).toBe(true);

    es.emit('ping');
    expect(connText()).toBe('● disconnected');
  });

  it('disconnects via the watchdog when heartbeats stop arriving', () => {
    const captured: Array<() => void> = [];
    harness = createStudioHarness({ epilogue: 'window.__connect = connect;' });
    const win = harness.window as unknown as Record<string, unknown>;
    FakeES.last = undefined;
    win.EventSource = FakeES;
    win.setInterval = ((fn: () => void) => {
      captured.push(fn);
      return captured.length;
    }) as unknown as typeof setInterval;

    (win.__connect as () => void)();
    const es = FakeES.last!;
    es.emit('hello', JSON.stringify({ instanceId: 'A' }));
    expect(connText()).toBe('● live');

    const realNow = (win.Date as DateConstructor).now;
    try {
      // 46 s is past the liveness window.
      (win.Date as unknown as { now: () => number }).now = () => realNow() + 46_000;
      captured.forEach((fn) => fn());
    } finally {
      (win.Date as unknown as { now: () => number }).now = realNow;
    }
    expect(connText()).toBe('● disconnected');
  });
});
