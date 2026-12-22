import { describe, expect, it } from 'vite-plus/test';
import { isLoopbackHost } from '../../../src/utils/aws-proxy.js';
import { isLoopbackHostname, isWildcardHostname } from '../../../src/local/studio-proxy.js';
import * as shared from '../../../src/utils/loopback-host.js';

const CASES: [host: string, isThisMachine: boolean][] = [
  ['127.0.0.1', true],
  ['127.0.0.53', true],
  ['127.5.5.5', true],
  ['localhost', true],
  ['LOCALHOST', true],
  ['::1', true],
  ['[::1]', true],
  ['0:0:0:0:0:0:0:1', true],
  ['::ffff:127.0.0.1', true],
  ['[::ffff:7f00:1]', true],
  ['0.0.0.0', true],
  ['::', true],
  ['[::]', true],
  ['::ffff:0.0.0.0', true],
  ['192.168.0.5', false],
  ['169.254.169.254', false],
  ['10.0.0.1', false],
  ['attacker.example', false],
  ['localhost.attacker.example', false],
  ['my-localhost', false],
  ['127.0.0.1.attacker.example', false],
  ['2130706433.attacker.example', false],
  ['999.0.0.1', false],
  ['[2001:db8::1]', false],
  ['::ffff:169.254.169.254', false],
  ['[::ffff:7f:1]', false],
  ['[::ffff:7f0:1]', false],
  ['', false],
];

describe('loopback predicates agree across the two security surfaces (issue #647)', () => {
  it.each(CASES)('%s', (host, isThisMachine) => {
    const studio = isLoopbackHostname(host) || isWildcardHostname(host);
    expect(studio, `studio-proxy on ${host}`).toBe(isThisMachine);
    expect(isLoopbackHost(host), `aws-proxy on ${host}`).toBe(isThisMachine);
  });

  it.each(['sub.localhost', 'localhost.'])('%s is this machine for aws-proxy only', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
    expect(isLoopbackHostname(host) || isWildcardHostname(host)).toBe(false);
  });

  it('both modules re-export the ONE shared implementation (issue go-to-k/cdk-local#666)', () => {
    expect(isLoopbackHost).toBe(shared.isLoopbackHost);
    expect(isLoopbackHostname).toBe(shared.isLoopbackHostname);
    expect(isWildcardHostname).toBe(shared.isWildcardHostname);
  });
});
