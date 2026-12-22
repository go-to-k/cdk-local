import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { handlerCtor } = vi.hoisted(() => ({ handlerCtor: vi.fn() }));

vi.mock('@smithy/node-http-handler', () => ({
  NodeHttpHandler: class {
    constructor(...args: unknown[]) {
      handlerCtor(...args);
    }
  },
}));

const { defaultProviderMock, chainMock } = vi.hoisted(() => {
  const chainMock = vi.fn();
  return { chainMock, defaultProviderMock: vi.fn(() => chainMock) };
});

vi.mock('@aws-sdk/credential-provider-node', () => ({ defaultProvider: defaultProviderMock }));

const { buildProxyClientConfig } = await import('../../../src/utils/aws-proxy.js');

const PROXY_ENV_KEYS = [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
] as const;

describe('buildProxyClientConfig handler count (issue #647)', () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of PROXY_ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    handlerCtor.mockClear();
    defaultProviderMock.mockClear();
    chainMock.mockReset();
    chainMock.mockResolvedValue({ accessKeyId: 'AKIA', secretAccessKey: 's' });
  });

  afterEach(() => {
    for (const key of PROXY_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('builds NO handler at all when no proxy variable is set', () => {
    expect(buildProxyClientConfig()).toEqual({});
    expect(handlerCtor).toHaveBeenCalledTimes(0);
  });

  it('builds exactly ONE handler for a config whose credentials are never resolved', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
    buildProxyClientConfig();
    expect(handlerCtor).toHaveBeenCalledTimes(1);
  });

  it('builds the SECOND handler only when the credential chain is first resolved, and never a third', async () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
    const config = buildProxyClientConfig();
    expect(handlerCtor).toHaveBeenCalledTimes(1);

    await config.credentials!();
    expect(handlerCtor).toHaveBeenCalledTimes(2);

    await config.credentials!();
    await config.credentials!();
    expect(handlerCtor).toHaveBeenCalledTimes(2);
    expect(defaultProviderMock).toHaveBeenCalledTimes(1);
  });

  it('builds ONE chain handler under CONCURRENT first resolutions', async () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
    const config = buildProxyClientConfig();

    await Promise.all([config.credentials!(), config.credentials!()]);

    expect(handlerCtor).toHaveBeenCalledTimes(2);
    expect(defaultProviderMock).toHaveBeenCalledTimes(1);
  });
});
