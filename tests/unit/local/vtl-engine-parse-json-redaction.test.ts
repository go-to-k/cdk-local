import { describe, expect, it } from 'vite-plus/test';
import { dispatchMockIntegration } from '../../../src/local/rest-v1-integrations.js';
import {
  buildDefaultUtil,
  buildVtlInput,
  buildVtlRequestContext,
  evaluateVtl,
  VtlEvaluationError,
  type VtlContext,
} from '../../../src/local/vtl-engine.js';

function contextWithBody(body: string): VtlContext {
  return {
    input: buildVtlInput(body, {}, {}, {}),
    context: buildVtlRequestContext({
      requestId: 'req-1',
      httpMethod: 'POST',
      resourcePath: '/login',
      stage: 'prod',
      sourceIp: '1.2.3.4',
      userAgent: 'test-agent',
    }),
    util: buildDefaultUtil(),
  };
}

function parseJsonFailure(body: string): string {
  try {
    evaluateVtl('$util.parseJson($input.body)', contextWithBody(body));
  } catch (err) {
    expect(err).toBeInstanceOf(VtlEvaluationError);
    return (err as Error).message;
  }
  return expect.fail('$util.parseJson should have thrown on a non-JSON body');
}

describe('$util.parseJson failure message (go-to-k/cdkd#2203)', () => {
  it('withholds the ~10-character prefix V8 quotes from a long body', () => {
    // The needle is the prefix: V8 never quotes past its window, so `not.toContain(body)` would
    // pass without redaction.
    const body = 'hunter2-my-db-password';
    const message = parseJsonFailure(body);

    expect(message).not.toContain('hunter2-my');
    expect(message).not.toContain('Unexpected token');

    expect(message).toContain('$util.parseJson');
    expect(message).toContain('SyntaxError');
    // Keep the trailing `)`: `argument length 22` is also a substring of `argument length 220`.
    expect(message).toContain(`argument length ${body.length})`);
  });

  it('withholds a SHORT body, which V8 quotes in FULL rather than truncating', () => {
    const body = 'pw42';
    const message = parseJsonFailure(body);

    expect(message).not.toContain(body);
    expect(message).not.toContain('Unexpected token');

    expect(message).toContain('$util.parseJson');
    expect(message).toContain('SyntaxError');
    expect(message).toContain('argument length 4)');
  });

  it('reports the COERCED length for every value that coerces to the empty string', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const toJsonUndefined = { toJSON: () => undefined };

    for (const [label, value] of [
      ['circular (stringify throws)', circular],
      ['function (stringify returns undefined)', () => 'x'],
      ['symbol (stringify returns undefined)', Symbol('s')],
      ['toJSON -> undefined', toJsonUndefined],
    ] as const) {
      let caught: unknown;
      try {
        buildDefaultUtil().parseJson(value);
      } catch (err) {
        caught = err;
      }
      expect(caught, label).toBeInstanceOf(VtlEvaluationError);
      expect((caught as Error).message, label).toContain('argument length 0)');
    }
  });

  it('reaches the empty-coercion path from a TEMPLATE, not just a direct call', () => {
    const ctx = contextWithBody('{"a":1}');
    let caught: unknown;
    try {
      evaluateVtl('$util.parseJson($input.params)', ctx);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VtlEvaluationError);
    expect((caught as Error).message).toContain('argument length 0)');
  });
});

describe('the 502 RESPONSE BODY must not carry the parsed input (go-to-k/cdkd#2203)', () => {
  // A MOCK integration's VTL context has a hardcoded empty body, so the caller-supplied value must
  // be a header.
  function mockRequestWithHeader(value: string) {
    return {
      method: 'POST',
      matchedPath: '/login',
      pathParameters: {},
      querystring: {},
      headers: { xpayload: value },
      body: Buffer.alloc(0),
      sourceIp: '1.2.3.4',
      userAgent: 'test-agent',
      stage: 'prod',
      resourcePath: '/login',
      requestId: 'req-1',
    };
  }

  it('returns 502 without the header value the template failed to parse', () => {
    const needle = 'hunter2pw';
    const outcome = dispatchMockIntegration(
      {
        kind: 'mock',
        requestTemplate: '#set($p = $util.parseJson($input.params(\'xpayload\')))\n{"statusCode": 200}',
        responses: [{ StatusCode: '200', ResponseTemplates: { 'application/json': '{"ok":true}' } }],
      },
      mockRequestWithHeader(needle)
    );

    expect(outcome.statusCode).toBe(502);
    const body = outcome.body.toString();

    expect(body).toContain('VTL request-template evaluation failed');
    expect(body).toContain('$util.parseJson');
    expect(body).toContain('SyntaxError');
    expect(body).toContain(`argument length ${needle.length})`);

    expect(body).not.toContain(needle);
    expect(body).not.toContain('Unexpected token');
  });
});
