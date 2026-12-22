import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const SRC = join(import.meta.dirname, '../../../src');

const SELF = 'utils/url-authority.ts';

const ADJACENCY_RE = /\$\{([^{}]*)\}:\$\{/g;
const HOSTISH_RE = /host|addr|ip|endpoint|origin|domain/i;

interface Allowed {
  readonly file: string;
  readonly contains: string;
  readonly why: string;
}

const NON_AUTHORITY: readonly Allowed[] = [
  {
    file: 'cli/commands/local-profile-credentials-file.ts',
    contains: '${file.hostPath}:${file.containerPath}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/docker-runner.ts',
    contains: "'--add-host', `${entry.host}:${entry.ip}`",
    why: 'docker `--add-host name:ip` grammar',
  },
  {
    file: 'local/ecs-task-runner.ts',
    contains: 'const mapping = `${h.host}:${h.ip}`',
    why: 'docker `--add-host name:ip` grammar (the SQS host blocks, #947)',
  },
  {
    file: 'local/docker-runner.ts',
    contains: "'-p', `${host}:${opts.hostPort}",
    why: 'docker `-p` publish grammar',
  },
  {
    file: 'local/docker-runner.ts',
    contains: "'-p', `${host}:${opts.debugPort}",
    why: 'docker `-p` publish grammar',
  },
  {
    file: 'local/docker-runner.ts',
    contains: "'-p', `${host}:${extra.hostPort}",
    why: 'docker `-p` publish grammar',
  },
  {
    file: 'local/docker-runner.ts',
    contains: '${mount.hostPath}:${mount.containerPath}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/ecs-task-runner.ts',
    contains: "'--add-host', `${h.host}:${h.ip}`",
    why: 'docker `--add-host name:ip` grammar',
  },
  {
    file: 'local/ecs-task-runner.ts',
    contains: 'const publish = `${containerHost}:${hostPort}',
    why: 'docker `-p` publish grammar',
  },
  {
    file: 'local/ecs-task-runner.ts',
    contains: '${profileCredentialsFile.hostPath}:${profileCredentialsFile.containerPath}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/ecs-task-runner.ts',
    contains: '${m.hostPath}:${m.containerPath}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/loopback-forwarder.ts',
    contains: '${opts.caHostPath}:${FORWARDER_CA_PATH}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/loopback-forwarder.ts',
    contains: '${opts.resignConfigHostPath}:${FORWARDER_RESIGN_CONFIG_PATH}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/ecs-task-runner.ts',
    contains: '${v.hostPath}:${mp.containerPath}',
    why: 'docker `-v` bind mount: two filesystem paths, no host',
  },
  {
    file: 'local/container-pool.ts',
    contains: 'on ${spec.containerHost}:${hostPort}',
    why: 'logger.debug prose, never parsed',
  },
  {
    file: 'local/ecs-service-runner.ts',
    contains: 'registered at ${containerHost}:${hostPort}',
    why: 'logger.info / warn prose, never parsed',
  },
  {
    file: 'local/front-door-server.ts',
    contains: 'Replica ${endpoint.host}:${endpoint.port} behind',
    why: 'the 504 RESPONSE BODY (writeError) — prose for a human, never parsed; the values are the replica pool\'s own endpoint, not request-derived',
  },
  {
    file: 'local/front-door-server.ts',
    contains: 'Failed to reach replica ${endpoint.host}:${endpoint.port}',
    why: 'the 502 RESPONSE BODY, twice — writeError on the HTTP path and writeRawHttpError on the upgrade path. Body, not header: it lands after the CRLF that ends the head, so it cannot inject one, and the values are the replica pool\'s own endpoint',
  },
  {
    file: 'local/front-door-server.ts',
    contains: 'WS upstream error (${endpoint.host}:${endpoint.port})',
    why: 'logger.debug prose, never parsed',
  },
];

const CONVERTED: readonly { file: string; contains: string; count?: number }[] = [
  { file: 'cli/commands/ecs-service-emulator.ts', contains: 'ALB front-door: ${server.scheme}://${formatAuthority(server.host, server.port)}' },
  { file: 'cli/commands/ecs-service-emulator.ts', contains: '${scheme}://${formatAuthority(ep.host, ep.hostPort)}' },
  { file: 'cli/commands/ecs-service-emulator.ts', contains: '${s.scheme}://${formatAuthority(s.host, s.port)}' },
  { file: 'cli/commands/local-start-api.ts', contains: 'Server listening on ${scheme}://${formatAuthority(host, port)}${pathSuffix}  (${label})' },
  { file: 'cli/commands/local-start-api.ts', contains: '(http://${formatAuthority(server.host, server.port)})' },
  { file: 'local/cloudfront-server.ts', contains: '`${scheme}://${formatAuthority(options.host, port)}`' },
  { file: 'local/agentcore-http-server.ts', contains: 'httpUrl: `http://${formatAuthority(host, port)}`' },
  { file: 'local/agentcore-http-server.ts', contains: 'wsUrl: `ws://${formatAuthority(host, port)}${bridge.path}`' },
  { file: 'local/agentcore-ws-bridge.ts', contains: 'url: `ws://${formatAuthority(host, port)}${attached.path}`' },
  { file: 'local/studio-server.ts', contains: 'url: `http://${formatAuthority(host, boundPort)}`' },
  { file: 'local/studio-proxy.ts', contains: 'url: `http://${formatAuthority(host, port)}`' },
  { file: 'local/ecs-task-runner.ts', contains: '`${formatAuthority(containerHost, hostPort)}${overrideNote}. `' },
  { file: 'local/ecs-task-runner.ts', contains: 'Reach it at ${formatAuthority(containerHost, hostPort)}.' },
  { file: 'local/websocket-mgmt-api.ts', contains: 'return `http://${formatAuthority(host, port)}/${stage}`' },
  { file: 'local/rie-client.ts', contains: 'RIE did not become ready on ${formatAuthority(host, port)}' },
  { file: 'local/rie-client.ts', contains: 'fetch(`http://${formatAuthority(host, port)}/`' },
  { file: 'local/rie-client.ts', contains: 'const url = `http://${formatAuthority(host, port)}${INVOKE_PATH}`', count: 2 },
  { file: 'local/agentcore-client.ts', contains: 'AgentCore agent did not become ready on ${formatAuthority(host, port)}', count: 2 },
  { file: 'local/agentcore-client.ts', contains: 'fetch(`http://${formatAuthority(host, port)}${PING_PATH}`' },
  { file: 'local/agentcore-client.ts', contains: 'fetch(`http://${formatAuthority(host, port)}${path}`' },
  { file: 'local/agentcore-client.ts', contains: 'const url = `http://${formatAuthority(host, port)}${INVOCATIONS_PATH}`' },
  { file: 'local/agentcore-mcp-client.ts', contains: 'const url = `http://${formatAuthority(host, port)}${MCP_PATH}`' },
  { file: 'local/agentcore-a2a-client.ts', contains: 'const url = `http://${formatAuthority(host, port)}${A2A_PATH}`' },
  { file: 'local/agentcore-ws-client.ts', contains: 'const url = `ws://${formatAuthority(host, port)}${WS_PATH}`', count: 2 },
  { file: 'local/agentcore-sigv4-sign.ts', contains: 'Host: formatAuthority(opts.host, opts.port)' },
  { file: 'local/front-door-server.ts', contains: 'isDefaultPort || port === \'\' ? formatHostForAuthority(host) : formatAuthority(host, port)' },
  { file: 'local/front-door-server.ts', contains: 'hostFromAuthority(hostHeaderValue ?? \'\')' },
];

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

interface Site {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function hostishAdjacencies(): Site[] {
  const sites: Site[] = [];
  for (const full of tsFiles(SRC)) {
    const file = relative(SRC, full).split(/[\\/]/).join('/');
    if (file === SELF) continue;
    const lines = readFileSync(full, 'utf8').split('\n');
    lines.forEach((text, i) => {
      for (const m of text.matchAll(ADJACENCY_RE)) {
        if (HOSTISH_RE.test(m[1] ?? '')) {
          sites.push({ file, line: i + 1, text: text.trim() });
          break;
        }
      }
    });
  }
  return sites;
}

describe('URL-authority composition sites (issue #599)', () => {
  const sites = hostishAdjacencies();

  it('finds the population it is meant to fence (guard the guard)', () => {
    expect(sites.length).toBeGreaterThan(10);
  });

  it('composes no `${host}:${port}` authority outside the declared non-authority set', () => {
    const unexplained = sites.filter(
      (s) => !NON_AUTHORITY.some((a) => a.file === s.file && s.text.includes(a.contains))
    );
    expect(
      unexplained.map((s) => `${s.file}:${s.line}  ${s.text}`),
      'a new `${host}:${port}` was composed by hand — route it through `formatAuthority` ' +
        '(src/utils/url-authority.ts), or add it to NON_AUTHORITY with the reason its colon is not a URL authority'
    ).toEqual([]);
  });

  it('carries no stale non-authority exemption', () => {
    const dead = NON_AUTHORITY.filter(
      (a) => !sites.some((s) => s.file === a.file && s.text.includes(a.contains))
    );
    expect(
      dead.map((a) => `${a.file}  ${a.contains}`),
      'an exemption no longer matches any source line — delete it'
    ).toEqual([]);
  });

  it('keeps every converted site routed through formatAuthority', () => {
    const reverted = CONVERTED.map((c) => {
      const want = c.count ?? 1;
      const got = readFileSync(join(SRC, c.file), 'utf8').split(c.contains).length - 1;
      return got === want ? undefined : `${c.file}  expected ${want}x, found ${got}x: ${c.contains}`;
    }).filter((x): x is string => x !== undefined);
    expect(
      reverted,
      'a site issue #599 converted no longer composes its authority through `formatAuthority` ' +
        '(an EXACT count, so one of two byte-identical sites cannot hide behind the other)'
    ).toEqual([]);
  });

  it('imports the helper in every file that uses it', () => {
    const files = [...new Set(CONVERTED.map((c) => c.file))];
    for (const file of files) {
      expect(readFileSync(join(SRC, file), 'utf8'), file).toMatch(
        /import \{[^}]*\bformatAuthority\b[^}]*\} from '\.\.?\/[^']*url-authority\.js';/
      );
    }
  });
});
