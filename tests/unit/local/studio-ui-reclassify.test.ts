import { describe, it, expect } from 'vite-plus/test';
import { createStudioHarness } from './studio-ui-harness.js';

interface FetchCall {
  method: string;
  url: string;
}

function recordingFetch(calls: FetchCall[]) {
  return (url: string, init?: { method?: string }) => {
    calls.push({ method: (init && init.method) || 'GET', url });
    if (url === '/api/targets') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ groups: [], dockerfiles: [] }),
      });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  };
}

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('Session bar re-classify on --from-cfn-stack change (issue #385)', () => {
  it('re-fetches /api/targets after the from-cfn-stack binding changes', async () => {
    const h = createStudioHarness();
    try {
      const calls: FetchCall[] = [];
      (h.window as unknown as { fetch: unknown }).fetch = recordingFetch(calls);

      const cfn = h.document.getElementById('sess-cfn') as HTMLInputElement;
      cfn.checked = true;
      cfn.dispatchEvent(new h.window.Event('change'));
      await tick();

      expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/config')).toBe(true);
      expect(calls.some((c) => c.url === '/api/targets')).toBe(true);
    } finally {
      h.close();
    }
  });

  it('does NOT re-fetch /api/targets when only the watch toggle changes', async () => {
    const h = createStudioHarness();
    try {
      const calls: FetchCall[] = [];
      (h.window as unknown as { fetch: unknown }).fetch = recordingFetch(calls);

      const watch = h.document.getElementById('sess-watch') as HTMLInputElement;
      watch.checked = true;
      watch.dispatchEvent(new h.window.Event('change'));
      await tick();

      expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/config')).toBe(true);
      expect(calls.some((c) => c.url === '/api/targets')).toBe(false);
    } finally {
      h.close();
    }
  });
});
