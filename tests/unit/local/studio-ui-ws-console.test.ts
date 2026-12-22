import { describe, it, expect, afterEach } from 'vite-plus/test';
import { createStudioHarness, type StudioHarness } from './studio-ui-harness.js';

let harness: StudioHarness;

afterEach(() => {
  harness?.close();
});

interface WsHarness extends StudioHarness {
  window: StudioHarness['window'] & { __renderWsConsole: (url: string) => HTMLElement };
}

function mountConsole(): { node: HTMLElement; input: HTMLInputElement; pre: HTMLElement } {
  harness = createStudioHarness({
    epilogue: 'window.__renderWsConsole = renderWsConsole;',
  }) as WsHarness;
  const win = harness.window as WsHarness['window'];

  class FakeWS {
    url: string;
    readyState = 1;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((e: unknown) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
    }
    send(d: string): void {
      this.sent.push(d);
    }
    close(): void {
      this.readyState = 3;
    }
  }
  (win as unknown as { WebSocket: unknown }).WebSocket = FakeWS;

  const node = win.__renderWsConsole('ws://127.0.0.1:9/ws');
  win.document.getElementById('workspace')!.appendChild(node);

  (node.querySelector('.ws-connect') as HTMLElement & { onclick: () => void }).onclick();

  const input = node.querySelector('.ws-input') as HTMLInputElement;
  const pre = node.querySelector('.ws-frames') as HTMLElement;
  return { node, input, pre };
}

function keydown(input: HTMLInputElement, ev: Partial<KeyboardEvent>): void {
  (input as unknown as { onkeydown: (e: Partial<KeyboardEvent>) => void }).onkeydown(ev);
}

describe('studio WebSocket console (renderWsConsole)', () => {
  it('an IME composition Enter (isComposing) does NOT send the frame', () => {
    const { input, pre } = mountConsole();
    input.value = 'hello';
    keydown(input, { key: 'Enter', isComposing: true });
    expect(input.value).toBe('hello');
    expect(pre.textContent).not.toContain('-> hello');
  });

  it('a legacy keyCode 229 Enter (IME signal) does NOT send the frame', () => {
    const { input } = mountConsole();
    input.value = 'world';
    keydown(input, { key: 'Enter', isComposing: false, keyCode: 229 });
    expect(input.value).toBe('world');
  });

  it('a plain Enter (no composition) sends the frame and clears the input', () => {
    const { input, pre } = mountConsole();
    input.value = 'hello';
    keydown(input, { key: 'Enter', isComposing: false });
    expect(input.value).toBe('');
    expect(pre.textContent).toContain('-> hello');
  });

  it('the Clear button empties the displayed frame log', () => {
    const { node, input, pre } = mountConsole();
    input.value = 'hello';
    keydown(input, { key: 'Enter', isComposing: false });
    expect(pre.textContent!.length).toBeGreaterThan(0);

    (node.querySelector('.ws-clear') as HTMLElement & { onclick: () => void }).onclick();
    expect(pre.textContent).toBe('');
  });

  it('the Clear button sits below Send and ABOVE the frame log (in a .clear-row), not in the header', () => {
    const { node } = mountConsole();
    expect(node.querySelector('h3 .ws-clear')).toBeNull();
    const clearBtn = node.querySelector('.clear-row .ws-clear');
    const sendBtn = node.querySelector('.ws-send');
    const frames = node.querySelector('.ws-frames');
    expect(clearBtn).not.toBeNull();
    expect(sendBtn).not.toBeNull();
    expect(frames).not.toBeNull();
    const NODE = (
      harness.window as unknown as {
        Node: { DOCUMENT_POSITION_FOLLOWING: number; DOCUMENT_POSITION_PRECEDING: number };
      }
    ).Node;
    expect(sendBtn!.compareDocumentPosition(clearBtn!) & NODE.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(frames!.compareDocumentPosition(clearBtn!) & NODE.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('the Connect button sits on its own row ABOVE the text input', () => {
    const { node, input } = mountConsole();
    const connectBtn = node.querySelector('.ws-connect');
    expect(connectBtn).not.toBeNull();
    const FOLLOWING = (
      harness.window as unknown as { Node: { DOCUMENT_POSITION_FOLLOWING: number } }
    ).Node.DOCUMENT_POSITION_FOLLOWING;
    expect(connectBtn!.compareDocumentPosition(input) & FOLLOWING).toBeTruthy();
    expect(connectBtn!.parentElement).not.toBe(input.parentElement);
  });
});
