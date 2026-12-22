import { JSDOM } from 'jsdom';
import { renderStudioHtml } from '../../../src/local/studio-ui.js';

export interface StudioHarness {
  window: Window & typeof globalThis;
  document: Document;
  buildOptions: (kind: string) => {
    node: HTMLElement;
    collect: () => Record<string, unknown> | undefined;
    collectRaw: () => string[];
  };
  buildHeaderEditor: () => {
    node: HTMLElement;
    collect: () => Record<string, string>;
    jsonError: () => string | null;
    prefill: (headers: Record<string, unknown>) => void;
  };
  close: () => void;
}

export interface HarnessOptions {
  epilogue?: string;
}

function extractScripts(html: string): string[] {
  const bodies: string[] = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    bodies.push(m[1]);
  }
  return bodies;
}

export function createStudioHarness(opts: HarnessOptions = {}): StudioHarness {
  const html = renderStudioHtml('TestStack', 'cdkl');
  // 'outside-only' does not run the page's <script> tags; they are evaluated manually.
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const window = dom.window as unknown as Window & typeof globalThis;

  // A never-resolving fetch parks the bootstrap with no open handles.
  (window as unknown as { fetch: () => Promise<unknown> }).fetch = () =>
    new Promise<unknown>(() => {
      /** never resolves — keeps the bootstrap inert with no open handles */
    });
  class FakeEventSource {
    addEventListener(): void {
      /** inert */
    }
    close(): void {
      /** inert */
    }
  }
  (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

  const scripts = extractScripts(html);
  for (const data of scripts.slice(0, scripts.length - 1)) {
    window.eval(data);
  }
  const studioScript = scripts[scripts.length - 1];

  const epilogue =
    (opts.epilogue ?? '') +
    '\nreturn { buildOptions: buildOptions, buildHeaderEditor: buildHeaderEditor };';

  const factory = new window.Function(studioScript + epilogue) as () => {
    buildOptions: StudioHarness['buildOptions'];
    buildHeaderEditor: StudioHarness['buildHeaderEditor'];
  };
  const captured = factory.call(window);

  return {
    window,
    document: window.document,
    buildOptions: captured.buildOptions,
    buildHeaderEditor: captured.buildHeaderEditor,
    close: () => window.close(),
  };
}

export function findCheckbox(node: ParentNode): HTMLInputElement {
  const cb = node.querySelector('input[type="checkbox"]');
  if (!cb) throw new Error('no checkbox in node');
  return cb as HTMLInputElement;
}
