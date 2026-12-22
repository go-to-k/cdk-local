import { readFileSync } from 'node:fs';
import type { ClientRequest } from 'node:http';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { defaultProviderMock, chainMock } = vi.hoisted(() => {
  const chainMock = vi.fn();
  return {
    chainMock,
    defaultProviderMock: vi.fn(() => chainMock),
  };
});

vi.mock('@aws-sdk/credential-provider-node', () => ({
  defaultProvider: defaultProviderMock,
}));

const {
  buildProxyClientConfig,
  isProxyEnvConfigured,
  EnvRoutingProxyAgent,
  resetProxySchemeWarnings,
} = await import('../../../src/utils/aws-proxy.js');
const { getLogger, setLogger } = await import('../../../src/utils/logger.js');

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

const REQ = {} as ClientRequest;

const httpsOpts = (host: string, port = 443) =>
  ({ secureEndpoint: true, host, port }) as Parameters<EnvRoutingProxyAgent['connect']>[1];
const httpOpts = (host: string, port = 80) =>
  ({ secureEndpoint: false, host, port }) as Parameters<EnvRoutingProxyAgent['connect']>[1];

function stubLogger(
  previous: object,
  warn: unknown,
  child?: unknown
): Record<string, unknown> {
  // Keep the prototype: spreading a ConsoleLogger instance drops its methods.
  const stub = Object.assign(
    Object.create(Object.getPrototypeOf(previous) as object) as Record<string, unknown>,
    previous,
    { warn }
  );
  stub['child'] = child ?? (() => stub);
  return stub;
}

function captureWarns(run: () => void): string[] {
  const warn = vi.fn();
  const previous = getLogger();
  setLogger(stubLogger(previous, warn) as never);
  try {
    run();
  } finally {
    setLogger(previous);
  }
  return warn.mock.calls.map((c) => String(c[0]));
}

describe('aws-proxy (issue #634)', () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of PROXY_ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    defaultProviderMock.mockClear();
    chainMock.mockReset();
    resetProxySchemeWarnings();
  });

  afterEach(() => {
    for (const key of PROXY_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('isProxyEnvConfigured', () => {
    it('is false with a clean environment', () => {
      expect(isProxyEnvConfigured()).toBe(false);
    });

    it.each(['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'])(
      'is true when %s is set',
      (key) => {
        process.env[key] = 'http://proxy.internal:3128';
        expect(isProxyEnvConfigured()).toBe(true);
      }
    );

    it('is false when only NO_PROXY is set (nothing to route to)', () => {
      process.env['NO_PROXY'] = '*';
      expect(isProxyEnvConfigured()).toBe(false);
    });

    it('is false when the variable is set but empty', () => {
      process.env['HTTPS_PROXY'] = '';
      expect(isProxyEnvConfigured()).toBe(false);
    });
  });

  describe('buildProxyClientConfig', () => {
    it('returns an EMPTY config when no proxy variable is set — zero behavior change', () => {
      expect(buildProxyClientConfig()).toEqual({});
      expect(buildProxyClientConfig({ profile: 'dev' })).toEqual({});
    });

    it('returns a requestHandler and a credentials provider when HTTPS_PROXY is set', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const config = buildProxyClientConfig();
      expect(config.requestHandler).toBeInstanceOf(NodeHttpHandler);
      expect(typeof config.credentials).toBe('function');
    });

    it('honors the lowercase https_proxy spelling too', () => {
      process.env['https_proxy'] = 'http://proxy.internal:3128';
      expect(buildProxyClientConfig().requestHandler).toBeInstanceOf(NodeHttpHandler);
    });

    it('builds a FRESH handler per call — NodeHttpHandler.destroy() destroys its agents unconditionally, so sharing one across clients would strand siblings', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const a = buildProxyClientConfig();
      const b = buildProxyClientConfig();
      expect(a.requestHandler).not.toBe(b.requestHandler);
    });

    it('resolves credentials through defaultProvider with the profile and a clientConfig carrying ONLY requestHandler', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      chainMock.mockResolvedValue({ accessKeyId: 'AKIA', secretAccessKey: 's' });
      const config = buildProxyClientConfig({ profile: 'corp' });
      const creds = await config.credentials!();
      expect(creds).toEqual({ accessKeyId: 'AKIA', secretAccessKey: 's' });
      expect(defaultProviderMock).toHaveBeenCalledTimes(1);
      const init = defaultProviderMock.mock.calls[0]![0] as {
        profile?: string;
        clientConfig?: Record<string, unknown>;
      };
      expect(init.profile).toBe('corp');
      // Only `requestHandler`: a `region` here would override the SSO portal region the chain
      // resolves from the profile.
      expect(Object.keys(init.clientConfig ?? {})).toEqual(['requestHandler']);
      expect(init.clientConfig!['requestHandler']).toBeInstanceOf(NodeHttpHandler);
    });

    it('gives the credential chain its OWN handler instance, not the service client one', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      chainMock.mockResolvedValue({ accessKeyId: 'AKIA', secretAccessKey: 's' });
      const config = buildProxyClientConfig();
      await config.credentials!();
      const init = defaultProviderMock.mock.calls[0]![0] as {
        clientConfig?: { requestHandler?: unknown };
      };
      expect(init.clientConfig!.requestHandler).not.toBe(config.requestHandler);
    });

    it('omits profile from the chain init when none is given', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      chainMock.mockResolvedValue({ accessKeyId: 'AKIA', secretAccessKey: 's' });
      await buildProxyClientConfig().credentials!();
      const init = defaultProviderMock.mock.calls[0]![0] as Record<string, unknown>;
      expect('profile' in init).toBe(false);
    });

    it('creates the chain once and reuses it across invocations (memoization preserved)', async () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      chainMock.mockResolvedValue({ accessKeyId: 'AKIA', secretAccessKey: 's' });
      const config = buildProxyClientConfig();
      await config.credentials!();
      await config.credentials!();
      expect(defaultProviderMock).toHaveBeenCalledTimes(1);
      expect(chainMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('EnvRoutingProxyAgent — per-request NO_PROXY routing', () => {
    it('routes an https target through the HTTPS_PROXY tunnel', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      expect(picked).toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('routes an http target through HttpProxyAgent when HTTP_PROXY is set', () => {
      process.env['HTTP_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpOpts('example.com'));
      expect(picked).toBeInstanceOf(HttpProxyAgent);
      agent.destroy();
    });

    it('connects DIRECT when no proxy variable applies to the protocol', () => {
      process.env['HTTP_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      expect(picked).toBeInstanceOf(HttpsAgent);
      expect(picked).not.toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('NO_PROXY entry is an EXACT hostname match: example.com does NOT exempt api.example.com', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = 'example.com';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('example.com'))).toBeInstanceOf(HttpsAgent);
      expect(agent.connect(REQ, httpsOpts('example.com'))).not.toBeInstanceOf(HttpsProxyAgent);
      expect(agent.connect(REQ, httpsOpts('api.example.com'))).toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('a leading dot makes the entry a suffix match: .example.com exempts api.example.com', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = '.example.com';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('api.example.com'))).not.toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('a leading ASTERISK is a suffix match too: *.example.com exempts api.example.com but NOT the apex', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = '*.example.com';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('api.example.com'))).not.toBeInstanceOf(HttpsProxyAgent);
      expect(agent.connect(REQ, httpsOpts('example.com'))).toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('honors the lowercase no_proxy spelling', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['no_proxy'] = 'example.com';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('example.com'))).not.toBeInstanceOf(HttpsProxyAgent);
      expect(agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toBeInstanceOf(
        HttpsProxyAgent
      );
      agent.destroy();
    });

    it('routes an IPv6 target through the proxy — the authority it builds is BRACKETED, and a bare `host:port` does not parse', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('2001:db8::1'))).toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('a NO_PROXY entry exempts an IPv6 target in its BRACKETED spelling', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = '[2001:db8::1]';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('2001:db8::1'))).not.toBeInstanceOf(HttpsProxyAgent);
      expect(agent.connect(REQ, httpsOpts('2001:db8::2'))).toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('a NO_PROXY :port entry applies only to that port', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = 'example.com:8443';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('example.com', 8443))).not.toBeInstanceOf(
        HttpsProxyAgent
      );
      expect(agent.connect(REQ, httpsOpts('example.com', 443))).toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('a bare * disables proxying entirely', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = '*';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).not.toBeInstanceOf(
        HttpsProxyAgent
      );
      agent.destroy();
    });

    it('the lowercase spelling wins over the uppercase one', () => {
      process.env['https_proxy'] = 'http://lower.internal:1080';
      process.env['HTTPS_PROXY'] = 'http://upper.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      expect(picked).toBeInstanceOf(HttpsProxyAgent);
      expect((picked as HttpsProxyAgent<string>).proxy.href).toBe('http://lower.internal:1080/');
      agent.destroy();
    });

    it('caches the inner proxy agent per proxy URL instead of rebuilding per connect()', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const first = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      const second = agent.connect(REQ, httpsOpts('s3.us-east-1.amazonaws.com'));
      expect(second).toBe(first);
      agent.destroy();
    });

    it('sets keepAlive + maxSockets explicitly — the SDK applies its defaults only to plain option bags, never to external Agent instances', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['NO_PROXY'] = 'proxy-exempt.internal';
      const agent = new EnvRoutingProxyAgent();
      const proxied = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com')) as HttpAgent;
      const direct = agent.connect(REQ, httpsOpts('proxy-exempt.internal')) as HttpAgent;
      expect(proxied).toBeInstanceOf(HttpsProxyAgent);
      expect(direct).not.toBeInstanceOf(HttpsProxyAgent);
      for (const a of [proxied, direct]) {
        // Check instance properties: HttpsProxyAgent overwrites `this.options`, losing `keepAlive`
        // / `maxSockets` there.
        expect(a.keepAlive).toBe(true);
        expect(a.maxSockets).toBe(50);
      }
      agent.destroy();
    });

    it('destroy() forwards to the cached proxy agents and the direct agents', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const proxied = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      const destroySpy = vi.spyOn(proxied as HttpAgent, 'destroy');
      agent.destroy();
      expect(destroySpy).toHaveBeenCalled();
    });
  });

  describe('EnvRoutingProxyAgent — proxy URL spellings', () => {
    it('a SCHEME-LESS value takes the REQUEST scheme: `HTTPS_PROXY=proxy.internal:3128` means TLS to the PROXY', () => {
      process.env['HTTPS_PROXY'] = 'proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      expect(picked).toBeInstanceOf(HttpsProxyAgent);
      expect((picked as HttpsProxyAgent<string>).proxy.href).toBe('https://proxy.internal:3128/');
      agent.destroy();
    });

    it('the same scheme-less value stays plain HTTP for an http target', () => {
      process.env['HTTP_PROXY'] = 'proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpOpts('example.com'));
      expect(picked).toBeInstanceOf(HttpProxyAgent);
      expect((picked as HttpProxyAgent<string>).proxy.href).toBe('http://proxy.internal:3128/');
      agent.destroy();
    });

    it('an UNPARSABLE value throws at connect time rather than silently connecting DIRECT', () => {
      process.env['HTTPS_PROXY'] = 'http://[';
      const agent = new EnvRoutingProxyAgent();
      expect(() => agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toThrow(TypeError);
      agent.destroy();
    });

    it('an unparsable value on the http side throws the same way', () => {
      process.env['HTTP_PROXY'] = '%%%';
      const agent = new EnvRoutingProxyAgent();
      expect(() => agent.connect(REQ, httpOpts('example.com'))).toThrow(TypeError);
      agent.destroy();
    });

    it('a NO_PROXY-exempt target is unaffected by an unparsable proxy value — the URL is never built', () => {
      process.env['HTTPS_PROXY'] = 'http://[';
      process.env['NO_PROXY'] = 'exempt.internal';
      const agent = new EnvRoutingProxyAgent();
      expect(agent.connect(REQ, httpsOpts('exempt.internal'))).not.toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });
  });

  describe('EnvRoutingProxyAgent — an unspeakable proxy scheme (issue go-to-k/cdk-local#663)', () => {
    it('falls back to a DIRECT agent for an https target when ALL_PROXY is SOCKS', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      expect(picked).toBeInstanceOf(HttpsAgent);
      expect(picked).not.toBeInstanceOf(HttpsProxyAgent);
      agent.destroy();
    });

    it('falls back on the http side too', () => {
      // `HttpProxyAgent` also extends `http.Agent`, so only the negative assertion discriminates.
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const agent = new EnvRoutingProxyAgent();
      const picked = agent.connect(REQ, httpOpts('example.com'));
      expect(picked).toBeInstanceOf(HttpAgent);
      expect(picked).not.toBeInstanceOf(HttpProxyAgent);
      agent.destroy();
    });

    it('warns, naming the SCHEME and withholding the URL — a proxy URL carries credentials', () => {
      process.env['ALL_PROXY'] = 'socks5://corp-user:s3cr3t@socks.internal:1080';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('socks5');
      expect(lines[0]).not.toContain('s3cr3t');
      expect(lines[0]).not.toContain('corp-user');
      expect(lines[0]).not.toContain('socks.internal');
    });

    it('warns ONCE per scheme, not once per request — connect() runs per AWS call', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        agent.connect(REQ, httpsOpts('s3.us-east-1.amazonaws.com'));
        agent.connect(REQ, httpOpts('example.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
    });

    it('a DIFFERENT unspeakable scheme warns again — the memo is per SCHEME, not "warned at all"', () => {
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        process.env['ALL_PROXY'] = 'socks4://127.0.0.1:1080';
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('socks5');
      expect(lines[1]).toContain('socks4');
    });

    it('an http:// proxy is still PROXIED and warns nothing — the fallback is about the SCHEME', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        expect(agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toBeInstanceOf(
          HttpsProxyAgent
        );
      });
      agent.destroy();
      expect(lines).toEqual([]);
    });

    it('is decided PER REQUEST: a speakable HTTPS_PROXY still tunnels while ALL_PROXY stays SOCKS', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy.internal:3128';
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        expect(agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toBeInstanceOf(
          HttpsProxyAgent
        );
        expect(agent.connect(REQ, httpOpts('example.com'))).not.toBeInstanceOf(HttpProxyAgent);
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
    });

    it('a NO_PROXY-exempt target under a SOCKS proxy goes direct WITHOUT a warn', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      process.env['NO_PROXY'] = 'exempt.internal';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        expect(agent.connect(REQ, httpsOpts('exempt.internal'))).not.toBeInstanceOf(
          HttpsProxyAgent
        );
      });
      agent.destroy();
      expect(lines).toEqual([]);
    });

    it('a value whose "://" is not at the start has no scheme to name', () => {
      process.env['ALL_PROXY'] = '/typo://proxy.internal:1080';
      const agent = new EnvRoutingProxyAgent();
      let picked: unknown;
      const lines = captureWarns(() => {
        picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(picked).not.toBeInstanceOf(HttpsProxyAgent);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('(unrecognized)');
    });

    it('names the scheme in LOWERCASE, so the memo cannot warn twice for one proxy', () => {
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        process.env['ALL_PROXY'] = 'SOCKS5://127.0.0.1:1080';
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
        agent.connect(REQ, httpsOpts('s3.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"socks5"');
    });

    it('an UPPERCASE http scheme is still speakable — the predicate is case-insensitive', () => {
      process.env['HTTPS_PROXY'] = 'HTTP://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        expect(agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toBeInstanceOf(
          HttpsProxyAgent
        );
      });
      agent.destroy();
      expect(lines).toEqual([]);
    });

    it('a value with credentials BEFORE the scheme names no username — the scheme match requires "://"', () => {
      process.env['HTTPS_PROXY'] = 'corp-user:s3cr3t@http://proxy.corp:3128';
      const agent = new EnvRoutingProxyAgent();
      let picked: unknown;
      const lines = captureWarns(() => {
        picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(picked).not.toBeInstanceOf(HttpsProxyAgent);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('(unrecognized)');
      expect(lines[0]).not.toContain('corp-user');
      expect(lines[0]).not.toContain('s3cr3t');
      expect(lines[0]).not.toContain('proxy.corp');
    });

    it('an absurdly long scheme run is not printed — the warn line stays bounded', () => {
      const long = 'a'.repeat(64);
      process.env['ALL_PROXY'] = `${long}://proxy.internal:1080`;
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('(unrecognized)');
      expect(lines[0]).not.toContain(long);
    });

    it('a LEADING SPACE in the proxy value still tunnels — it did before this guard existed', () => {
      process.env['HTTPS_PROXY'] = ' http://proxy.internal:3128';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        expect(picked).toBeInstanceOf(HttpsProxyAgent);
        expect((picked as HttpsProxyAgent<string>).proxy.href).toBe(
          'http://proxy.internal:3128/'
        );
      });
      agent.destroy();
      expect(lines).toEqual([]);
    });

    it('the memo is shared across AGENT INSTANCES — one line per process, not per SDK client', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const first = new EnvRoutingProxyAgent();
      const second = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        first.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        second.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      first.destroy();
      second.destroy();
      expect(lines).toHaveLength(1);
    });

    it('logs through the "aws-proxy" child prefix', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const warn = vi.fn();
      const previous = getLogger();
      const child = vi.fn(() => stubLogger(previous, warn));
      const agent = new EnvRoutingProxyAgent();
      setLogger(stubLogger(previous, warn, child) as never);
      try {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      } finally {
        setLogger(previous);
        agent.destroy();
      }
      expect(child).toHaveBeenCalledWith('aws-proxy');
      expect(warn).toHaveBeenCalledTimes(1);
    });

    describe('buildProxyClientConfig under an unspeakable-only environment (issue go-to-k/cdk-local#674)', () => {
      it('returns {} for a SOCKS-only ALL_PROXY, with or without a profile, and never builds the chain', () => {
        process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
        expect(isProxyEnvConfigured()).toBe(true);
        let plain: unknown;
        let withProfile: unknown;
        captureWarns(() => {
          plain = buildProxyClientConfig();
          withProfile = buildProxyClientConfig({ profile: 'corp' });
        });
        expect(plain).toEqual({});
        expect(withProfile).toEqual({});
        expect(defaultProviderMock).not.toHaveBeenCalled();
      });

      it('warns ONCE naming only the scheme, sharing the memo with request-time routing', () => {
        process.env['ALL_PROXY'] = 'socks5://corp-user:s3cr3t@socks.internal:1080';
        const agent = new EnvRoutingProxyAgent();
        const lines = captureWarns(() => {
          buildProxyClientConfig();
          buildProxyClientConfig();
          agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        });
        agent.destroy();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('"socks5"');
        expect(lines[0]).not.toContain('corp-user');
        expect(lines[0]).not.toContain('s3cr3t');
        expect(lines[0]).not.toContain('socks.internal');
      });

      it('warns once PER unspeakable scheme when several are set', () => {
        process.env['HTTPS_PROXY'] = 'socks5://127.0.0.1:1080';
        process.env['ALL_PROXY'] = 'socks4://127.0.0.1:1081';
        let config: unknown;
        const lines = captureWarns(() => {
          config = buildProxyClientConfig();
        });
        expect(config).toEqual({});
        expect(lines).toHaveLength(2);
        expect(lines.some((l) => l.includes('"socks5"'))).toBe(true);
        expect(lines.some((l) => l.includes('"socks4"'))).toBe(true);
      });

      it('a value with :// NOT at the start is unspeakable and named "(unrecognized)", never by its username', () => {
        process.env['HTTPS_PROXY'] = 'corp-user:s3cr3t@http://proxy.corp:3128';
        let config: unknown;
        const lines = captureWarns(() => {
          config = buildProxyClientConfig();
        });
        expect(config).toEqual({});
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('(unrecognized)');
        expect(lines[0]).not.toContain('corp-user');
      });

      it.each([
        ['NO_PROXY=* (proxying disabled outright)', '*'],
        ['a NO_PROXY suffix covering every AWS endpoint', '.amazonaws.com'],
      ])('still returns {} but stays SILENT under %s, as request-time routing would', (_l, noProxy) => {
        process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
        process.env['NO_PROXY'] = noProxy;
        let config: unknown;
        const lines = captureWarns(() => {
          config = buildProxyClientConfig();
        });
        expect(config).toEqual({});
        expect(lines).toEqual([]);
      });

      it('names only the value proxy-from-env would SELECT, not a shadowed uppercase twin', () => {
        process.env['all_proxy'] = 'socks5://127.0.0.1:1080';
        process.env['ALL_PROXY'] = 'socks4://127.0.0.1:1081';
        let config: unknown;
        const lines = captureWarns(() => {
          config = buildProxyClientConfig();
        });
        expect(config).toEqual({});
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('"socks5"');
      });

      it.each([
        [
          'a speakable HTTP_PROXY beside a SOCKS HTTPS_PROXY',
          { HTTPS_PROXY: 'socks5://127.0.0.1:1080', HTTP_PROXY: 'http://proxy.internal:3128' },
        ],
        [
          'a scheme-less value (proxy-from-env prepends the request scheme)',
          { ALL_PROXY: 'socks5://127.0.0.1:1080', HTTPS_PROXY: 'proxy.internal:3128' },
        ],
        ['a whitespace-padded http:// value', { HTTPS_PROXY: ' http://proxy.internal:3128' }],
        ['an uppercase HTTPS:// scheme', { ALL_PROXY: 'HTTPS://proxy.internal:3128' }],
      ])('keeps the FULL fragment when any set value is usable: %s', (_label, env) => {
        Object.assign(process.env, env);
        let config: { requestHandler?: unknown; credentials?: unknown } = {};
        const lines = captureWarns(() => {
          config = buildProxyClientConfig();
        });
        expect(config.requestHandler).toBeInstanceOf(NodeHttpHandler);
        expect(typeof config.credentials).toBe('function');
        expect(lines).toEqual([]);
      });
    });

    it.each([
      ['at the 32-character bound, the scheme is still named', 32, true],
      ['one character past it, it is not', 33, false],
    ])('%s', (_label, length, named) => {
      const scheme = `a${'b'.repeat(length - 1)}`;
      expect(scheme).toHaveLength(length);
      process.env['ALL_PROXY'] = `${scheme}://proxy.internal:1080`;
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(named ? `"${scheme}"` : '(unrecognized)');
    });

    it('trims the UNSPEAKABLE path too, so the scheme is named rather than "(unrecognized)"', () => {
      process.env['ALL_PROXY'] = ' socks5://127.0.0.1:1080';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"socks5"');
      expect(lines[0]).not.toContain('(unrecognized)');
    });

    it('a leading NON-BREAKING SPACE now works where it used to throw', () => {
      // Keep these as escapes: literal invisible characters are unreadable in diffs and
      // ungreppable.
      const value = '\u00A0http://proxy.internal:3128\uFEFF';
      expect(value.codePointAt(0)).toBe(0x00a0);
      expect(value.codePointAt(value.length - 1)).toBe(0xfeff);
      expect(() => new URL(value)).toThrow(TypeError);
      process.env['HTTPS_PROXY'] = value;
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        const picked = agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        expect(picked).toBeInstanceOf(HttpsProxyAgent);
        expect((picked as HttpsProxyAgent<string>).proxy.href).toBe(
          'http://proxy.internal:3128/'
        );
      });
      agent.destroy();
      expect(lines).toEqual([]);
    });

    it('INTERNAL whitespace still throws — a real typo stays loud', () => {
      process.env['HTTPS_PROXY'] = 'http://proxy .internal:3128';
      const agent = new EnvRoutingProxyAgent();
      expect(() => agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toThrow(TypeError);
      agent.destroy();
    });

    it('a value whose scheme merely LOOKS like a username is named as the scheme', () => {
      process.env['HTTPS_PROXY'] = 'alice://s3cr3t@proxy.corp:3128';
      const agent = new EnvRoutingProxyAgent();
      const lines = captureWarns(() => {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
      });
      agent.destroy();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"alice"');
      expect(lines[0]).not.toContain('s3cr3t');
    });

    it('a throwing logger must not break ROUTING — the request still falls back to DIRECT', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const warn = vi.fn((): void => {
        throw new Error('logger down');
      });
      const previous = getLogger();
      const agent = new EnvRoutingProxyAgent();
      setLogger(stubLogger(previous, warn) as never);
      try {
        for (const host of ['sts.us-east-1.amazonaws.com', 's3.us-east-1.amazonaws.com']) {
          const picked = agent.connect(REQ, httpsOpts(host));
          expect(picked).toBeInstanceOf(HttpsAgent);
          expect(picked).not.toBeInstanceOf(HttpsProxyAgent);
        }
      } finally {
        setLogger(previous);
        agent.destroy();
      }
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('a TRANSIENT logger failure still gets its warn on a later request', () => {
      process.env['ALL_PROXY'] = 'socks5://127.0.0.1:1080';
      const lines: string[] = [];
      let calls = 0;
      const warn = vi.fn((message: unknown): void => {
        calls += 1;
        if (calls === 1) throw new Error('transient');
        lines.push(String(message));
      });
      const previous = getLogger();
      const agent = new EnvRoutingProxyAgent();
      setLogger(stubLogger(previous, warn) as never);
      try {
        agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'));
        agent.connect(REQ, httpsOpts('s3.us-east-1.amazonaws.com'));
        agent.connect(REQ, httpsOpts('lambda.us-east-1.amazonaws.com'));
      } finally {
        setLogger(previous);
        agent.destroy();
      }
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"socks5"');
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('an UNPARSABLE value still THROWS — a typo has no working setup behind it', () => {
      process.env['HTTPS_PROXY'] = 'http://[';
      const agent = new EnvRoutingProxyAgent();
      expect(() => agent.connect(REQ, httpsOpts('sts.us-east-1.amazonaws.com'))).toThrow(TypeError);
      agent.destroy();
    });
  });

  describe('one site owns the routing decision', () => {
    it('src/utils/aws-proxy.ts calls getProxyForUrl exactly once, inside resolveProxyForTarget', () => {
      const source = readFileSync(new URL('../../../src/utils/aws-proxy.ts', import.meta.url), {
        encoding: 'utf-8',
      });
      // Strip comment spans, not whole lines, so code after an inline block comment is still
      // counted.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
      expect(code.match(/getProxyForUrl\(/g) ?? []).toHaveLength(1);
      const body = /function resolveProxyForTarget\([^)]*\): string \{([\s\S]*?)\n\}/.exec(code);
      expect(body).not.toBeNull();
      expect(body![1]).toContain('getProxyForUrl(');

    });

    // 30 s: the cold import can exceed 5 s under load. Do not hoist it, or it runs before
    // `beforeEach` scrubs the proxy env.
    it('resetProxySchemeWarnings is not on the host-facing surface', async () => {
      const internal = await import('../../../src/internal.js');
      expect(Object.keys(internal)).not.toContain('resetProxySchemeWarnings');
      expect(Object.keys(internal)).toContain('buildProxyClientConfig');
    }, 30_000);
  });
});
