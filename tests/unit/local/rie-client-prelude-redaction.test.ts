/**
 * Tested through invokeRieStreaming because the suppression lives in the caller, not in
 * parseStreamingPrelude.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { invokeRieStreaming } from '../../../src/local/rie-client.js';

const SEPARATOR = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]);

let server: Server;
let port: number;
type StreamHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
let nextStreamResponse: StreamHandler | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    const handler = nextStreamResponse;
    if (!handler) {
      res.statusCode = 200;
      res.end('{}');
      return;
    }
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(() => {
        if (!res.headersSent) res.statusCode = 500;
        if (!res.writableEnded) res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  port = addr.port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
});

async function rejectionMessage(payload: Buffer): Promise<string> {
  nextStreamResponse = (_req, res) => {
    res.writeHead(200);
    res.end(payload);
  };
  try {
    await invokeRieStreaming('127.0.0.1', port, {}, 5000);
  } catch (err) {
    return (err as Error).message;
  }
  return expect.fail('invokeRieStreaming should have rejected on an unparseable prelude');
}

describe('invokeRieStreaming prelude failure message (go-to-k/cdkd#2203)', () => {
  it('withholds the ~10-character prefix V8 quotes from a spurious NUL match in binary output', async () => {
    // A tar header NUL-pads after the file name, so the name becomes the parsed prelude.
    const name = 'customer-database-dump.sql';
    const tarHeader = Buffer.alloc(512);
    tarHeader.write(name, 0, 'utf8');
    const message = await rejectionMessage(
      Buffer.concat([tarHeader, Buffer.from('...archive payload...')])
    );

    // Assert on the prefix: V8 truncates its quote, so not.toContain(name) would pass without the
    // fix.
    expect(message).not.toContain('customer-d');

    expect(message).toContain('prelude is not valid JSON');
    expect(message).toContain('SyntaxError');
    // Keep the leading '; ', or an inflated byte count still matches as a substring.
    expect(message).toContain(`; ${name.length} bytes before the 8-NUL separator`);
    // Match the whole remediation clause: the diagnosis sentence also names
    // HttpResponseStream.from.
    expect(message).toContain('calling HttpResponseStream.from(...) frames the response explicitly');
  });

  it('withholds a SHORT prelude, which V8 quotes in FULL rather than truncating', async () => {
    const bogus = 'not-json{';
    const message = await rejectionMessage(
      Buffer.concat([Buffer.from(bogus), SEPARATOR, Buffer.from('body')])
    );

    expect(message).not.toContain(bogus);

    expect(message).toContain('prelude is not valid JSON');
    expect(message).toContain('SyntaxError');
    expect(message).toContain(`; ${bogus.length} bytes before the 8-NUL separator`);
  });

  it('counts BYTES, not UTF-16 code units, in the reported prelude size', () => {
    const multibyte = '\u3042\u3044\u3046\u3048';
    const preludeBuf = Buffer.from(multibyte, 'utf8');
    expect(preludeBuf.length).toBe(12);
    expect(multibyte.length).toBe(4);

    return rejectionMessage(
      Buffer.concat([preludeBuf, SEPARATOR, Buffer.from('body')])
    ).then((message) => {
      expect(message).toContain('; 12 bytes before the 8-NUL separator');
      expect(message).not.toContain('; 4 bytes before the 8-NUL separator');
      expect(message).not.toContain(multibyte);
      expect(message).not.toContain('Unexpected token');
    });
  });

  it('keeps the non-object-prelude diagnosis verbatim (valid JSON, wrong shape)', async () => {
    const message = await rejectionMessage(
      Buffer.concat([Buffer.from('"a string"'), SEPARATOR, Buffer.from('body')])
    );

    expect(message).toContain('prelude is not a JSON object');
    expect(message).not.toContain('is not valid JSON');
    expect(message).not.toContain('HttpResponseStream.from');
  });

  it('keeps the statusCode diagnosis verbatim (valid JSON object, bad statusCode)', async () => {
    const message = await rejectionMessage(
      // Must be non-numeric: an absent statusCode defaults to 200.
      Buffer.concat([Buffer.from('{"statusCode":"abc"}'), SEPARATOR, Buffer.from('body')])
    );

    expect(message).toContain('statusCode must be a number');
    expect(message).toContain('got string');
    expect(message).not.toContain('is not valid JSON');
    expect(message).not.toContain('HttpResponseStream.from');
  });

  it('keeps the empty-prelude diagnosis verbatim', async () => {
    // Whitespace, not empty: empty bytes take the synthesized-prelude path.
    const message = await rejectionMessage(
      Buffer.concat([Buffer.from('   '), SEPARATOR, Buffer.from('body')])
    );

    expect(message).toContain('empty prelude');
    expect(message).not.toContain('is not valid JSON');
    expect(message).not.toContain('HttpResponseStream.from');
  });
});
