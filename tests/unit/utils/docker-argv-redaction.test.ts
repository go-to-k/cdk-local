import { describe, expect, it } from 'vite-plus/test';
import { redactDockerArgvValues } from '../../../src/utils/docker-argv-redaction.js';

describe('redactDockerArgvValues', () => {
  it('masks the VALUE of -e / --env / --opt / --label and keeps the KEY', () => {
    expect(
      redactDockerArgvValues([
        'run',
        '-e',
        'DB_URL=postgres://u:pw@h/db',
        '--env',
        'API_TOKEN=t0ps3cret',
        '--opt',
        'o=addr=fs,password=hunter2',
        '--label',
        'owner=alice',
        'img',
      ])
    ).toEqual([
      'run',
      '-e',
      'DB_URL=***',
      '--env',
      'API_TOKEN=***',
      '--opt',
      'o=***',
      '--label',
      'owner=***',
      'img',
    ]);
  });

  it('masks an EMPTY key (`-e =value`) — a non-sensitive `` key reaches the argv verbatim', () => {
    expect(redactDockerArgvValues(['run', '-e', '=hunter2-empty-key', 'img'])).toEqual([
      'run',
      '-e',
      '=***',
      'img',
    ]);
  });

  it('leaves a value-less `-e KEY` alone (the form partitionSensitiveEnv emits)', () => {
    const args = ['run', '-e', 'AWS_SECRET_ACCESS_KEY', '-e', 'PLAIN=v', 'img'];
    expect(redactDockerArgvValues(args)).toEqual([
      'run',
      '-e',
      'AWS_SECRET_ACCESS_KEY',
      '-e',
      'PLAIN=***',
      'img',
    ]);
  });

  it('does not mutate the input array and tolerates a trailing bare flag', () => {
    const args = ['run', '-e', 'K=v'];
    const copy = [...args];
    redactDockerArgvValues(args);
    expect(args).toEqual(copy);
    expect(redactDockerArgvValues(['-e'])).toEqual(['-e']);
    expect(redactDockerArgvValues([])).toEqual([]);
  });

  it('leaves a non-value-bearing flag alone — a container id / image / CIDR is the diagnostic', () => {
    const args = ['network', 'create', '--subnet', '169.254.170.0/24', 'cdkd-local-task-x'];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });

  it('masks a --build-arg VALUE and keeps its KEY (issue #2623)', () => {
    const args = [
      'build',
      '--tag',
      'cdkd-asset-abc',
      '--build-arg',
      'NPM_TOKEN=npm_2623LaneRegistryToken',
      '--build-arg',
      'NODE_VERSION=20',
      '.',
    ];
    expect(redactDockerArgvValues(args)).toEqual([
      'build',
      '--tag',
      'cdkd-asset-abc',
      '--build-arg',
      'NPM_TOKEN=***',
      '--build-arg',
      'NODE_VERSION=***',
      '.',
    ]);
    expect(redactDockerArgvValues(args)[2]).toBe('cdkd-asset-abc');
  });

  it('masks the JOINED `--flag=KEY=VALUE` spelling too (issue #2623 review)', () => {
    expect(
      redactDockerArgvValues([
        './build.sh',
        '--build-arg=NPM_TOKEN=npm_2623JoinedSpelling',
        '--env=API_KEY=k_2623Joined',
        '--output=type=docker',
        'NOT_A_FLAG=keepme-2623',
      ])
    ).toEqual([
      './build.sh',
      '--build-arg=NPM_TOKEN=***',
      '--env=API_KEY=***',
      '--output=type=docker',
      'NOT_A_FLAG=keepme-2623',
    ]);
  });

  it('masks a cache backend CREDENTIAL param and keeps the rest of the list (issue #2623 review)', () => {
    expect(
      redactDockerArgvValues([
        'build',
        '--cache-to',
        'type=s3,region=us-east-1,bucket=b,access_key_id=AKIA2623,secret_access_key=wJal2623Secret',
        '--cache-from',
        'type=gha,Token=gha_2623CaseInsensitive',
        '.',
      ])
    ).toEqual([
      'build',
      '--cache-to',
      // Everything after the first masked param is masked: the comma join is lossy, so it may be
      // the credential's tail.
      'type=s3,region=us-east-1,bucket=b,access_key_id=***,***',
      '--cache-from',
      'type=gha,Token=***',
      '.',
    ]);
  });

  it('masks a cache credential whose value CONTAINS a comma, tail and all (issue #2623 round 2)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,region=us-east-1,secret_access_key=head2623,tail2623Secret,bucket=b',
      ])
    ).toEqual([
      '--cache-to',
      'type=s3,region=us-east-1,secret_access_key=***,***,***',
    ]);
    expect(redactDockerArgvValues(['--cache-to', 'type=gha,token=aa,bb2623'])).toEqual([
      '--cache-to',
      'type=gha,token=***,***',
    ]);
  });

  it('masks a continuation that LOOKS like an allowlisted param (issue #2623 round 3)', () => {
    expect(redactDockerArgvValues(['--cache-to', 'type=gha,token=aa,name=bb2623Tail'])).toEqual([
      '--cache-to',
      'type=gha,token=***,***',
    ]);
  });

  it("keeps buildx's legacy `--cache-from <NAME>` shorthand whole (issue #2623 round 3)", () => {
    const args = ['build', '--cache-from', 'myrepo/img:cache', '.'];
    expect(redactDockerArgvValues(args)).toEqual(args);
    expect(redactDockerArgvValues(['--cache-from=alpine:latest'])).toEqual([
      '--cache-from=alpine:latest',
    ]);
  });

  it('leaves an EMPTY cache value alone — `***` would assert a secret (issue #2623 round 3)', () => {
    expect(redactDockerArgvValues(['--cache-to', ''])).toEqual(['--cache-to', '']);
  });

  it('strips userinfo and query from a URL locator param (issue #2623 round 3)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=azblob,account_url=https://acct.blob.core.windows.net?sig=SAS2623Secret',
      ])
    ).toEqual(['--cache-to', 'type=azblob,account_url=https://acct.blob.core.windows.net?***']);
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://user:pw2623@minio.local:9000',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=https://***@minio.local:9000']);
    const plain = ['--cache-to', 'type=s3,endpoint_url=https://minio.local:9000'];
    expect(redactDockerArgvValues(plain)).toEqual(plain);
  });

  it("masks pflag's CLUSTERED shorthand `-itdeKEY=VALUE` (issue #2623 round 3)", () => {
    expect(redactDockerArgvValues(['run', '-itdeNPM_TOKEN=npm_2623Clustered', 'img'])).toEqual([
      'run',
      '-itdeNPM_TOKEN=***',
      'img',
    ]);
  });

  it("masks a CLUSTERED shorthand whose value is a SEPARATE token (issue #2623 round 4)", () => {
    expect(redactDockerArgvValues(['run', '-itde', 'K=npm_2623Separated', 'img'])).toEqual([
      'run',
      '-itde',
      'K=***',
      'img',
    ]);
    expect(redactDockerArgvValues(['run', '-de', 'K=npm_2623Separated', 'img'])).toEqual([
      'run',
      '-de',
      'K=***',
      'img',
    ]);
    const untouched = ['run', '-itd', 'K=keepme-2623', 'img'];
    expect(redactDockerArgvValues(untouched)).toEqual(untouched);
  });

  it('fails CLOSED on a URL locator with no recognisable authority (issue #2623 round 4)', () => {
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=user:pw2623@minio.local:9000'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=//user:pw2623@minio.local'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=//***@minio.local']);
  });

  it('strips a userinfo containing a literal slash, and a fragment (issue #2623 round 4)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://AKIA:wJal/rX2623@minio.local',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=https://***@minio.local']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=azblob,account_url=https://h#sig=SAS2623'])
    ).toEqual(['--cache-to', 'type=azblob,account_url=https://h#***']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://user:p?w2623@h/x'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=https://***@h/x']);
  });

  it('fails CLOSED when a COMMA inside userinfo cuts the `@` away (issue #2623 round 5)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://AKIAX:wJalr2623,XyZ@minio.local',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    const port = ['--cache-to', 'type=s3,endpoint_url=https://minio.local:9000'];
    expect(redactDockerArgvValues(port)).toEqual(port);
  });

  it('masks a URL param when a LATER part carries the severed `@` (issue #2623 round 6)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://ghp_2623BareToken,TAIL@github.com',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://admin:12345,tail2623@minio.local',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://tok2623/x,TAIL@h',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    // Keep several later parts: with only one, a `some` to `every` mutation goes undetected.
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://ghp_2623MultiTail,TAIL@github.com,region=us-east-1,bucket=b',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***,***,***']);
    const intact = ['--cache-to', 'type=s3,endpoint_url=https://h:9000,region=us-east-1'];
    expect(redactDockerArgvValues(intact)).toEqual(intact);
  });

  it('masks a `user:password` host even with NO `@` anywhere (issue #2623 round 6)', () => {
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://AKIA:wJalr2623Secret'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://admin:1234567'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
    const port = ['--cache-to', 'type=s3,endpoint_url=https://minio.local:65535'];
    expect(redactDockerArgvValues(port)).toEqual(port);
  });

  it('keeps a bracketed IPv6 endpoint intact (issue #2623 round 6)', () => {
    const args = [
      '--cache-to',
      'type=s3,endpoint_url=http://[::1]:9000,region=us-east-1,bucket=b',
    ];
    expect(redactDockerArgvValues(args)).toEqual(args);
    const linkLocal = ['--cache-to', 'type=s3,endpoint_url=http://[fd00::1]:5000'];
    expect(redactDockerArgvValues(linkLocal)).toEqual(linkLocal);
    // `K`/`w`/`J` are deliberately non-hex, so the bracketed text cannot pass as an IPv6 literal.
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://[AKIA:wJalr2623]'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
  });

  it('leaves an EMPTY URL locator value alone (issue #2623 round 5)', () => {
    const args = ['--cache-to', 'type=s3,endpoint_url=,region=us-east-1'];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });

  it('leaves an EMPTY cache param part alone at ANY index (issue #2623 round 4)', () => {
    expect(redactDockerArgvValues(['--cache-to', 'type=s3,,region=us-east-1'])).toEqual([
      '--cache-to',
      'type=s3,,region=us-east-1',
    ]);
  });

  it('masks an UNRECOGNISED cache param — the list is an ALLOWLIST (issue #2623 round 2)', () => {
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,bucket=b,future_param=cred2623Unknown'])
    ).toEqual(['--cache-to', 'type=s3,bucket=b,future_param=***']);
  });

  it('masks pflag ATTACHED short-flag form `-eKEY=VALUE` (issue #2623 round 2)', () => {
    expect(
      redactDockerArgvValues(['run', '-eNPM_TOKEN=npm_2623Attached', '-e', 'K=v', 'img'])
    ).toEqual(['run', '-eNPM_TOKEN=***', '-e', 'K=***', 'img']);
    expect(redactDockerArgvValues(['-eNOEQUALS'])).toEqual(['-eNOEQUALS']);
  });

  it('leaves a cache flag with NO credential param untouched (issue #2623 review)', () => {
    const args = ['build', '--cache-from', 'type=registry,ref=example.com/cache:latest', '.'];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });

  it('leaves --secret and --build-context alone — both carry a LOCATOR, not a value (issue #2623)', () => {
    const args = [
      'build',
      '--secret',
      'id=npmrc,src=./.npmrc',
      '--build-context',
      'sources=../sources',
      '--ssh',
      'default',
      '.',
    ];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });
});

