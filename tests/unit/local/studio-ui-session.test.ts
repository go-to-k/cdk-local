import { describe, it, expect } from 'vite-plus/test';
import { createStudioHarness } from './studio-ui-harness.js';

describe('Session bar assume-role checkbox (issue #349)', () => {
  it('keeps the checkbox checked + reveals the ARN input after clicking it', async () => {
    const h = createStudioHarness();
    try {
      (h.window as unknown as { fetch: unknown }).fetch = () =>
        Promise.resolve({ ok: true, json: () => Promise.resolve({}) });

      const cb = h.document.getElementById('sess-role-on') as HTMLInputElement;
      const input = h.document.getElementById('sess-role') as HTMLInputElement;
      expect(cb).toBeTruthy();
      expect(input).toBeTruthy();
      expect(input.style.display).toBe('none');

      cb.checked = true;
      cb.dispatchEvent(new h.window.Event('change'));

      await new Promise((r) => setTimeout(r, 20));

      expect(cb.checked).toBe(true);
      expect(input.style.display).not.toBe('none');
    } finally {
      h.close();
    }
  });

  it('hides the ARN input + clears the binding when unchecked', async () => {
    const h = createStudioHarness();
    try {
      const patched: Array<Record<string, unknown>> = [];
      (h.window as unknown as { fetch: unknown }).fetch = (_url: string, init?: { body?: string }) => {
        if (init && typeof init.body === 'string') patched.push(JSON.parse(init.body));
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      };

      const cb = h.document.getElementById('sess-role-on') as HTMLInputElement;
      const input = h.document.getElementById('sess-role') as HTMLInputElement;

      cb.checked = true;
      cb.dispatchEvent(new h.window.Event('change'));
      await new Promise((r) => setTimeout(r, 5));
      input.value = 'arn:aws:iam::1:role/Demo';
      input.dispatchEvent(new h.window.Event('change'));
      await new Promise((r) => setTimeout(r, 5));
      expect(patched.at(-1)).toMatchObject({ assumeRole: 'arn:aws:iam::1:role/Demo' });

      cb.checked = false;
      cb.dispatchEvent(new h.window.Event('change'));
      await new Promise((r) => setTimeout(r, 20));
      expect(input.style.display).toBe('none');
      expect(patched.at(-1)).toMatchObject({ assumeRole: null });
    } finally {
      h.close();
    }
  });
});
