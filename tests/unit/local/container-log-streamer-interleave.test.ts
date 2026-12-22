import { describe, it, expect } from 'vite-plus/test';
import { writePrefixedLines } from '../../../src/local/container-log-streamer.js';

/**
 * Separate file: a file-level `vi.mock` of the streamer would shadow the real
 * `writePrefixedLines`.
 */
describe('writePrefixedLines per-replica isolation', () => {
  it('two concurrent prefix streams keep each line under its OWN prefix (no cross-contamination)', () => {
    const writes: string[] = [];
    const out = {
      write: (chunk: string): boolean => {
        writes.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WritableStream;

    let r0Buf = '';
    let r1Buf = '';
    const r0Prefix = '[svc=Demo r=0 c=app] ';
    const r1Prefix = '[svc=Demo r=1 c=app] ';

    r0Buf = writePrefixedLines(r0Prefix, r0Buf + 'r0-part-', out);
    expect(writes).toHaveLength(0);

    r1Buf = writePrefixedLines(r1Prefix, r1Buf + 'r1-line-A\nr1-part-', out);
    expect(writes).toEqual(['[svc=Demo r=1 c=app] r1-line-A\n']);
    expect(r0Buf).toBe('r0-part-');
    expect(r1Buf).toBe('r1-part-');

    r0Buf = writePrefixedLines(r0Prefix, r0Buf + 'one\n', out);
    expect(writes[writes.length - 1]).toBe('[svc=Demo r=0 c=app] r0-part-one\n');
    expect(r0Buf).toBe('');

    r1Buf = writePrefixedLines(r1Prefix, r1Buf + 'B\n', out);
    expect(writes[writes.length - 1]).toBe('[svc=Demo r=1 c=app] r1-part-B\n');
    expect(r1Buf).toBe('');

    expect(writes).toEqual([
      '[svc=Demo r=1 c=app] r1-line-A\n',
      '[svc=Demo r=0 c=app] r0-part-one\n',
      '[svc=Demo r=1 c=app] r1-part-B\n',
    ]);
  });
});
