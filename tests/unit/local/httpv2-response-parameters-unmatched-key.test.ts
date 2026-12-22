import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import {
  applyResponseParameters,
  type ResponseParameterContext,
} from '../../../src/local/httpv2-service-integration.js';
import { getLogger } from '../../../src/utils/logger.js';

describe('applyResponseParameters — unmatched key surfaces a warn', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ctx: ResponseParameterContext = {
    context: {},
    stageVariables: {},
  };

  it('warns (not debugs) when a ResponseParameters key does not match the expected shape', () => {
    const warnSpy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const debugSpy = vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    const result = applyResponseParameters(
      { statusCode: 200, body: 'ok', headers: {} },
      {
        '200': {
          'appen:header.x-custom': 'value',
        },
      },
      ctx
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers).toEqual({});
    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns.length).toBeGreaterThan(0);
    expect(warns[0]).toContain('key appen:header.x-custom does not');
    expect(warns[0]).toContain('append|overwrite|remove');
    const debugs = debugSpy.mock.calls.map((c) => String(c[0]));
    expect(debugs.join('\n')).not.toContain('appen:header.x-custom');
  });

  it('renders a forging key as one JSON literal (#761)', () => {
    const warnSpy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    applyResponseParameters(
      { statusCode: 200, body: 'ok', headers: {} },
      { '200': { "a' b\u001b[2Kforged": 'value' } },
      ctx
    );
    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns[0]).toContain('ResponseParameters: key "a\' b [2Kforged" does not match');
  });

  it('reserved-header skip path fires its own warn (mirrors unmatched-key warn for symmetry)', () => {
    const warnSpy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    applyResponseParameters(
      { statusCode: 200, body: 'ok', headers: {} },
      {
        '200': {
          'overwrite:header.content-length': '42',
        },
      },
      ctx
    );
    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns.some((w) => w.includes('header content-length is reserved'))).toBe(true);
    expect(warns.some((w) => w.includes('does not match the expected shape'))).toBe(false);
  });

  it('does NOT warn for a well-formed key (overwrite:header.foo applies and stays quiet)', () => {
    const warnSpy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const result = applyResponseParameters(
      { statusCode: 200, body: 'ok', headers: {} },
      { '200': { 'overwrite:header.x-custom': 'value' } },
      ctx
    );
    expect(result.headers['x-custom']).toBe('value');
    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns.some((w) => w.includes('does not match the expected shape'))).toBe(false);
  });
});
