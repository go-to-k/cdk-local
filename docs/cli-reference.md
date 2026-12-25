# cdk-local CLI Reference

This document covers every `cdkl` subcommand and flag in detail. For a
hands-on walkthrough, start with [getting-started.md](./getting-started.md).
For deeper notes on the local-execution model (route discovery, container
lifecycle, mTLS, authorizers, networking), see
[local-emulation.md](./local-emulation.md). When something breaks, see
[troubleshooting.md](./troubleshooting.md).

cdk-local's subcommands, all under the `cdkl` binary:

| Subcommand | Emulates | Backed by |
| --- | --- | --- |
| `cdkl list` (alias `cdkl ls`) | Lists the app's runnable targets (no execution) | Synthesis only — no Docker |
| `cdkl invoke <target>` | One-shot Lambda invoke | AWS Lambda Runtime Interface Emulator (RIE) container |
| `cdkl invoke-agentcore <target>` | One-shot Bedrock AgentCore Runtime invoke | Agent (container or fromCodeAsset / fromS3 managed-runtime) on its protocol contract — HTTP (`POST /invocations` + `GET /ping` on 8080), MCP (`POST /mcp` on 8000), A2A (`POST /` on 9000), or AGUI (SSE + `/ws` WebSocket on 8080) |
| `cdkl start-api` | Long-running HTTP server — API Gateway (REST v1 / HTTP API / WebSocket) + Lambda Function URL | RIE container pool + `node:http` listener (one server per discovered API) |
| `cdkl run-task <target>` | ECS `RunTask` for one task | docker network + ECS metadata sidecar (`amazon/amazon-ecs-local-container-endpoints`) |
| `cdkl start-service <targets...>` | Long-running ECS `Service` emulator (replicas only, no load balancer) | `run-task` machinery per replica + shared docker network + restart-on-exit watcher |
| `cdkl start-alb <targets...>` | ECS service(s) behind an ALB + a local front-door on each listener port | `start-service` machinery + host-side `node:http` reverse proxy round-robining the replicas |
| `cdkl start-agentcore <target>` | Long-running warm serve of an AgentCore Runtime — HTTP / AGUI (`POST /invocations` + `GET /ping` **and** the `/ws` WebSocket endpoint), MCP (`POST /mcp`), or A2A (`POST /`), all repeatable against one warm container | Agent container (booted once, kept warm) + a host HTTP server proxying the protocol's routes, plus (HTTP / AGUI only) a `/ws` bridge that injects the session-id / `Authorization` headers a browser can't set, all on one port |
| `cdkl start-web-function <target>` | Long-running serve of one AWS Lambda Web Function revision | The revision's code bundle (a cdk.out file asset) in a Lambda base-image container running its own HTTP server on `AWS_LAMBDA_HTTP_ENDPOINT`, the port published straight to the host |
| `cdkl start-microvm <target>` | Long-running run of AWS Lambda MicroVMs from one `MicrovmImage` (`--count` of them), lifecycle hooks included | The image's code artifact (a cdk.out file asset holding a `Dockerfile`) built once with `docker build`, one container per MicroVM, each behind its own host-side `node:http` front door doing the port routing, header stripping and suspend / resume / terminate control |
| `cdkl start-cloudfront <target>` | Long-running serve of a CloudFront distribution — viewer-request -> origin -> viewer-response over S3 / Lambda Function URL / Lambda Web Function endpoint origins, with CloudFront Functions and Lambda@Edge | Host-side `node:http` front door running CloudFront Functions in-process; Lambda@Edge and Function URL origins in RIE containers, Web Function endpoint origins as `start-web-function` runs them, S3 origins from local files or real S3 |
| `cdkl studio` | Interactive web console over every runnable target — invoke / serve from the browser, watch a live activity timeline | `node:http` server hosting the embedded UI; spawns the same `invoke` / `start-api` / `start-alb` / `start-service` runners as child processes |

The run commands (`invoke` / `invoke-agentcore` / `start-api` / `run-task` /
`start-service` / `start-alb`) require Docker on the developer's machine. The
first run pulls the relevant base image (~600MB for the language-specific
Lambda images, ~50MB for `provided.*`, the agent's own container base for
`invoke-agentcore`, plus the ECS metadata sidecar for
`run-task` / `start-service` / `start-alb`). Subsequent runs reuse the cached image;
pass `--no-pull` to skip the `docker pull` round-trip. `cdkl list` only
synthesizes the app, so it needs no Docker.

## Common flags

Shared across every `cdkl` subcommand (declared in
[src/cli/options.ts](../src/cli/options.ts)):

| Option | Default | Description |
| --- | --- | --- |
| `--verbose` | off | Enable verbose / debug logging. |
| `--profile <profile>` | unset | AWS profile name (consumed by the SDK default credential chain). |
| `--role-arn <arn>` | unset | IAM role ARN to assume for AWS API calls. Also reads `CDKL_ROLE_ARN` env var. |
| `-y, --yes` | off | Automatically answer interactive prompts with the recommended response. |
| `-a, --app <cmd-or-dir>` | — | CDK app command (e.g. `"node app.ts"`) or path to a pre-synthesized cloud assembly directory (e.g. `"cdk.out"`). Falls back to `CDKL_APP` env or the `app` field in `cdk.json`. |
| `--output <path>` | `cdk.out` | Output directory for synthesis. |
| `-c, --context <key=value>` | — | Set CDK context values. One `key=value` per flag; repeat the flag for more. |
| `--region <region>` | — | AWS region for the host-side SDK calls (STS `GetCallerIdentity` for `${AWS::AccountId}` resolution, `AssumeRole` for `--assume-role`, the `--from-cfn-stack` CFn client) and the container's `AWS_REGION` env var. Defaults to `AWS_REGION` / `AWS_DEFAULT_REGION` env, then the synthesized stack region, then the `--profile`'s configured region. |
| `--aws-emulator [url]` | off | Run against a local AWS Emulator (default `https://127.0.0.1:9297`) for the command's own AWS calls and every workload container; also reads `CDK_LOCAL_AWS_EMULATOR`. Registered by every command that starts containers, and by `studio`, which forwards it. See [AWS endpoints, CA bundles and credentials inside containers](#aws-endpoints-ca-bundles-and-credentials-inside-containers). |
| `--ca-bundle <file>` | host `AWS_CA_BUNDLE` | PEM CA bundle mounted read-only into every workload container. Registered by every command that starts containers, and by `studio`, which forwards it. |

The `--from-cfn-stack` / `--stack-region` family is described in the
per-command sections below.

## AWS endpoints, CA bundles and credentials inside containers

Every command that starts a workload container (`invoke`, `start-api`,
`run-task`, `start-service`, `start-alb`, `start-web-function`,
`start-microvm`, `start-cloudfront`, `invoke-agentcore`,
`start-agentcore`) applies the same rules to it. `cdkl studio` takes the
same two flags and forwards them to every command it starts:

- **Endpoint overrides are forwarded.** `AWS_ENDPOINT_URL`, every
  `AWS_ENDPOINT_URL_<SERVICE>`, and the active profile's `endpoint_url`
  reach the container unchanged (`AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`
  turns this off). A value the template or `--env-vars` sets for the same
  key wins. A loopback endpoint (`127.0.0.1`, `localhost`, `::1`) keeps its
  URL: cdk-local starts a small forwarder container in the workload's
  network namespace that listens on `127.0.0.1:<port>` there and forwards to
  the host, so a certificate issued for `127.0.0.1` still verifies and S3
  keeps path-style addressing. The forwarder image is pulled before the
  workload starts. An ECS task container (`run-task`, `start-service`,
  `start-alb`) starts inside a forwarder that is already up, so its first
  AWS call goes through; that forwarder holds the container's network
  aliases and published ports (Docker refuses both on a container that
  shares another's network), so `docker ps --filter network=<name>` lists
  the forwarder rather than the container, and the forwarder is removed
  after the container (it survives a `--watch` soft reload). Any other workload's
  forwarder joins within moments of it, so an app there that calls AWS in
  its very first instant relies on its SDK's connection retry; that
  forwarder stops with the workload (and is restarted after a `--watch` soft
  reload). Ctrl-C while a forwarder is still starting removes it (and,
  for a forwarder attached after start, the workload too). When
  containers cannot reach the port, cdk-local warns with the fix. On Linux
  the endpoint must ALSO listen on the Docker bridge gateway: run AWS
  Emulator's Docker image with `-p 127.0.0.1:9297:9297 -p 172.17.0.1:9297:9297`
  (use your bridge's gateway). Do not bind `0.0.0.0` on a host; that opens
  it to your network.
- **A CA bundle is mounted.** `--ca-bundle <file>`, else the host's
  `AWS_CA_BUNDLE`, else the profile's `ca_bundle`, is bind-mounted read-only
  at `/cdk-local-aws/ca-bundle.pem` (with the public root CAs appended), and
  `AWS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and
  `SSL_CERT_FILE` point at it. The JVM reads none of these, so a Java
  handler gets nothing from a PEM bundle: under `--aws-emulator` it gets
  the emulator's trust store (below); for any other endpoint, put a trust
  store in the function and set `JAVA_TOOL_OPTIONS` yourself (template
  environment or `--env-vars`).
- **Credentials default to your credential chain.** With no credential
  flag, a container gets what the host's default chain resolves
  (`AWS_PROFILE`, the shared credentials / config files, SSO). The
  precedence is `--assume-role` > `--profile` > the default chain. A
  `run-task` / `start-service` / `start-alb` container gets default-chain
  credentials as `AWS_*` env
  (unless its own env names a credential source: an `AWS_*` key,
  `AWS_PROFILE`, `AWS_SHARED_CREDENTIALS_FILE`,
  `AWS_WEB_IDENTITY_TOKEN_FILE` or an `AWS_CONTAINER_CREDENTIALS_*` URI; an
  `--env-vars` `"AWS_ACCESS_KEY_ID": null` opts out), and
  `--profile` credentials from a mounted shared credentials file; only an
  assumed task role is served by the metadata sidecar.
- **`AWS_DEFAULT_REGION` follows `AWS_REGION`**, as on Lambda and ECS, so
  boto3 finds the region.

### A refused `--assume-role`: role permission emulation

A role CDK creates trusts only its service principal (`lambda.amazonaws.com`,
`ecs-tasks.amazonaws.com`, ...), so `--assume-role` / `--assume-task-role` of a
deployed execution role is refused with `AccessDenied` unless you add your
principal to the role's trust policy. When that happens, cdk-local
**emulates** the role instead: it reads the role's inline and attached managed
policies and gets credentials for **you** with those policies as STS session
policies, so the workload can do only what both you and the role allow, and a
permission the role lacks fails locally the way it would in AWS.

- **IAM user credentials**: `sts:GetFederationToken`, no flag needed. A
  GetFederationToken session cannot call IAM, nor STS except
  `GetCallerIdentity`, and temporary IAM-user credentials (GetSessionToken /
  MFA) cannot call it at all.
- **Any other credentials** (IAM Identity Center, a role session): pass
  `--emulate-role-via <arn>` naming a role you **can** assume; cdk-local
  assumes it with the execution role's policies as session policies.
- Reading the role needs `iam:GetRole`, `iam:ListRolePolicies`,
  `iam:GetRolePolicy` and `iam:ListAttachedRolePolicies`, and the role must
  be in your credentials' account. A role with a permissions boundary is not
  emulated: session policies cannot reproduce a boundary.
- Only `AccessDenied` triggers it: an expired or invalid token
  (`ExpiredToken`, `InvalidClientTokenId`) keeps its error.
- A role with no policy gets a deny-all session policy. STS limits session
  policies to 10 managed policy ARNs and 2,048 characters (the inline
  policies are combined into one minified document without `Sid`s); past
  either limit, or when STS answers `PackedPolicyTooLarge`, cdk-local warns
  and the command does what a refused assume did before: `start-service`,
  `start-alb` (ECS services), `run-task` and `start-api` stop with the error,
  and the Lambda-shaped and AgentCore commands warn and forward your own
  credentials.
- It is an **approximation**, and says so once per role: resource-based
  policies, KMS key policies and `aws:PrincipalArn` conditions that name the
  role see a different principal; the role's session tags are not
  reproduced; policy variables such as `aws:username`
  take the session's values.
- The IAM and STS calls go where the refused `AssumeRole` went: to the
  endpoint under `--aws-emulator`, to real AWS in mixed mode.
- Under `--aws-emulator` (not mixed mode) there is no `GetFederationToken`
  fallback: AWS Emulator's own user is allowed everything without any IAM
  policy, so a federation session, which intersects that user's policies
  with the role's, would be allowed nothing. cdk-local warns once instead
  (let the role's trust policy allow the emulator's identity, for example
  the account root `arn:aws:iam::000000000000:root`, or pass
  `--emulate-role-via`) and the command does what a refused assume did
  before. `--emulate-role-via` still works there: that role has its own
  policies in the emulator.

`--emulate-role-via` is on every command that takes `--assume-role` (`invoke`,
`invoke-agentcore`, `start-agentcore`, `start-api`, `run-task`,
`start-service`, `start-alb`, `start-cloudfront`, `start-web-function`,
`start-microvm`); given without the role flag it has no effect and says so.
Under `cdkl studio`, set it per target in "All options".

```bash
cdkl start-service MyStack/Service --from-cfn-stack --assume-role \
  --emulate-role-via arn:aws:iam::123456789012:role/Developer
```

### `--aws-emulator [url]`

`--aws-emulator` (or `CDK_LOCAL_AWS_EMULATOR=1`, or `CDK_LOCAL_AWS_EMULATOR=<url>`)
runs a command against a local AWS Emulator. The URL defaults to
`https://127.0.0.1:9297`; its port selects the emulator run's files in
`~/.aws/emulator/<port>/`. For any other local endpoint, use the default
`AWS_ENDPOINT_URL` forwarding and `--ca-bundle` described above.

- Before anything else, cdk-local checks `GET <url>/__admin/health` with
  the run's `ca.pem`; when the emulator does not answer, the command stops
  and says what to check (is it running, on that port, on an address this
  machine reaches).
- cdk-local's own AWS calls — `--from-cfn-stack` reads, `{{resolve:...}}`,
  STS — go to the emulator, so a stack deployed there with `cdk deploy`
  binds with `--from-cfn-stack`.
- With no state source, a template environment variable that references a
  resource is dropped with a warning, and one hint follows: pass
  `--from-cfn-stack` (a stack deployed into the emulator with `cdk deploy`),
  a host CLI's `--from-state`, or `--env-vars`.
- Containers get `AWS_ENDPOINT_URL=<url>`, `AWS_EC2_METADATA_DISABLED=true`,
  `AWS_DISABLE_HOST_PREFIX_INJECTION=true` and
  `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=false`, and only the emulator's
  credentials: the keys in `~/.aws/emulator/<port>/emulator_credentials`,
  or fixed placeholder keys when that file is missing but the emulator is
  healthy (it runs with `--auth off`; cdk-local says so in one line). The
  one exception is a role session the emulator's own STS issued for
  `--assume-role` / `--assume-task-role`: it replaces the emulator's keys,
  so the workload runs as the role and AWS Emulator enforces the role's
  policies (a call the role does not allow is denied). The role's trust
  policy must allow the emulator's identity (for example
  `arn:aws:iam::000000000000:root`); a CDK-created role trusts only its
  service principal, and its refused assume is handled as in
  [role permission emulation](#a-refused---assume-role-role-permission-emulation). Host
  `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` /
  `AWS_PROFILE` / `AWS_SHARED_CREDENTIALS_FILE` / `AWS_CONFIG_FILE` never
  reach a container, and the `--profile` credentials file is not mounted,
  so a handler that misses the endpoint fails instead of reaching real AWS.
- The run's `ca.pem` (or `--ca-bundle` / `AWS_CA_BUNDLE`) is mounted as
  above; certificate verification stays on.
- SQS may go through a sidecar. AWS Emulator before 1.0.580 answers
  `CreateQueue` / `GetQueueUrl` / `ListQueues` / `ListDeadLetterSourceQueues`
  with real-looking queue URLs (`https://sqs.<region>.amazonaws.com/<account>/<queue>`),
  and the AWS SDK for JavaScript v3 sends an SQS request to its queue URL's
  host, which would leave the emulator; 1.0.580 and later answer with a URL
  on the endpoint the request reached. At startup cdk-local sends the
  emulator one read-only `ListQueues` in the run's region: when the queue
  URL it returns is local, no sidecar runs (go-to-k/cdk-local#935).
  Otherwise (a real-looking URL, no queue in that region yet, or no answer),
  with an https URL whose run wrote its `ca.pem`, containers also get
  `AWS_ENDPOINT_URL_SQS=https://127.0.0.1:47297`, a sidecar inside the
  workload's network namespace. The sidecar rewrites those URLs (the
  URL fields only, never a message body) to `https://127.0.0.1:47297/<account>/<queue>`,
  so the next call stays local. It forwards each request unchanged (the
  container already signs with the emulator's keys) over TLS verified
  against the emulator's CA, and serves its own certificate from a CA made
  for each run, which the container's CA bundle and Java trust store also
  trust. Every other service goes straight to the emulator. A container's own
  `AWS_ENDPOINT_URL_SQS` wins. On the host network, with a plain http URL
  or with no run `ca.pem`, no sidecar runs and SQS uses `AWS_ENDPOINT_URL`:
  the AWS SDK for JavaScript v3's call to a real-shaped queue URL from an
  answer is then refused inside the container (pass
  `useQueueUrlAsEndpoint: false` to its `SQSClient` there).
- A container env value that is exactly a real SQS queue URL is rewritten to
  the same queue on the container's SQS endpoint, and every real SQS host
  name maps to `127.0.0.1` in the container's `/etc/hosts`, so a queue URL
  read at run time (SSM, Secrets Manager, a file) fails closed instead of
  reaching real SQS (go-to-k/cdk-local#947; a container whose SQS is
  excepted to real AWS gets neither). See
  [local-emulation.md](local-emulation.md#--aws-emulator-url) for what is covered.
- For Java, when the URL is https and the run wrote a `truststore.p12`, a
  trust store holding the run's CA (and the SQS sidecar's CA) is mounted
  read-only at `/cdk-local-aws/truststore.p12` and `JAVA_TOOL_OPTIONS` gets
  `-Djavax.net.ssl.trustStore=/cdk-local-aws/truststore.p12 -Djavax.net.ssl.trustStoreType=PKCS12`,
  appended to the container's own `JAVA_TOOL_OPTIONS` (left alone when that
  already names a trust store). As in AWS Emulator's own guidance, this
  trust store replaces the JVM's default one, so the handler then reaches
  the emulator but no other HTTPS host.
- For a loopback URL, the forwarder repeats the health check through
  `127.0.0.1:<port>` inside the container network with that CA as each
  container starts; a failure stops the command with the fix instead of a
  handler timeout.

Deploy and destroy are not part of cdk-local; deploy into the emulator with
your usual tool.

### Mixed mode (`"real-aws"` in `--env-vars`)

`--aws-emulator` makes the emulator the target for everything; `"real-aws"`
carves out exceptions. To keep chosen services on real AWS, set their
`AWS_ENDPOINT_URL_<SERVICE>` to `"real-aws"` in the `--env-vars` file (under
`Parameters` for every workload, or under one resource's section) and pass
`--aws-emulator`:

```json
{ "Parameters": { "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws" } }
```

Every other service stays on the emulator, so a forgotten entry fails
closed. A container that keeps an exception then holds your real
credentials: its excepted services get their real regional endpoint, and
every other request goes through a re-signing sidecar that signs it again with
the emulator's keys, so the emulator keeps its signature checking. S3
streaming uploads are re-signed up to 100 MiB per request.
`--from-cfn-stack` resolves the excepted services' names from the stack
deployed to real AWS and every other name from the emulator's copy, so deploy
the stack to both under the same name; cdk-local's own reads for a workload
(`{{resolve:...}}`, ECS `Secrets`) take the same per-service route, and so
do the deployed artifacts: with `AWS_ENDPOINT_URL_ECR` excepted the image is
pulled from real ECR (likewise `S3` for an AgentCore `fromS3` bundle and
`LAMBDA` for a literal layer ARN), and unmarked they come from the emulator. Without
`--aws-emulator` a `"real-aws"` entry is a no-op, so one `env.json` works with
and without the flag. **Breaking change:** the old `"aws-emulator"` value
(which sent one service to the emulator) is refused with a migration message.
Full rules, the value table, the credential model and the two setups it is
made for:
[local-emulation.md#mixed-mode-everything-in-aws-emulator-chosen-services-in-real-aws](./local-emulation.md#mixed-mode-everything-in-aws-emulator-chosen-services-in-real-aws).

## Extra arguments are rejected, not discarded

A command that takes ONE target — `invoke`, `invoke-agentcore`,
`run-task`, `start-agentcore`, `start-cloudfront`, `start-web-function`, `start-microvm` — or none at all —
`list`, `studio` — exits `1` with
`error: too many arguments. Expected N arguments but got M.` when handed
more:

```console
$ cdkl invoke MyStack:FnA MyStack:FnB
error: too many arguments. Expected 1 argument but got 2.
```

Up to cdk-local 0.148.x the extra arguments were **silently discarded**:
that command ran `FnA` alone and exited `0`, so it looked like both had
run. Naming several targets was never supported by these commands; the
second one was simply dropped. Pass one target per invocation.

`start-api`, `start-alb` and `start-service` declare a variadic
`[targets...]` and are unaffected — they accept several targets by
design.

Relatedly, a negative-number-shaped argument such as `-1` is now read as
a VALUE rather than rejected as an unknown option, so a mistyped
`-3000` is taken as a target name and fails later as "not found" instead
of immediately.

Both follow from the `commander` 14 upgrade.

## Repeatable flags take one value per flag

Every repeatable value flag — `-c, --context`, `--host-port`, `--lb-port`,
`--image-override`, `--image-build-arg`, `--image-build-secret`,
`--image-target`, `--image-context`, `studio`'s `--stack`, and the rest —
takes exactly ONE value per occurrence, as the AWS CDK CLI does for
`--context`. Repeat the flag for several values:

```console
$ cdkl start-service --host-port 80=8080 --host-port 443=8443 MyStack/MySvc
```

A target written after such a flag stays the target. Before
go-to-k/cdk-local#1020 these flags were variadic, so
`cdkl start-service --host-port 80=8080 MyStack/MySvc` read
`MyStack/MySvc` as a second `--host-port` value and selected no target.
The old space-separated form (`--host-port 80=8080 443=8443`) no longer
works: on `start-service`, `start-alb` and `start-api`, which take several
targets, the second value is read as a target; on a single-target command
and on `studio` it is refused as too many arguments.

## Interactive target selection

The five run commands — `invoke`, `invoke-agentcore`, `run-task`,
`start-service`, `start-api` — open an arrow-key picker (powered by
`@clack/prompts`) when you OMIT the positional target in an interactive
terminal, instead of making you type a CDK path / logical ID. `invoke` /
`invoke-agentcore` / `run-task` pick a single target; `start-service` /
`start-api` open a multi-select (pick
one or more). The list is the same set `cdkl list` prints, so a Function
URL appears under its backing Lambda. (There is no `-i` / `--interactive`
flag — bare-in-a-TTY is the trigger.)

The multi-select starts with **nothing** selected. Space toggles the
current row, `→` selects all, `←` clears all, and Enter confirms — then a
Y/n confirmation runs before launch (declining returns to the picker with
the selection kept). Submitting with nothing selected asks whether to exit
(so a stray Enter never launches anything). For `start-api`,
each selected API is served on its own port; to serve them all, press `→`
then Enter (or, outside a TTY, just run bare `start-api` — see below).
Each API row is tagged with its surface kind — `REST API v1` /
`HTTP API v2` / `Function URL` / `WebSocket` — so otherwise-similar
surfaces are easy to tell apart. (The picker shows the CDK display path,
not the stack-qualified logical ID — `cdkl list -l` still prints it.)

The picker requires a TTY. In a non-interactive context (CI, pipes,
redirected stdin/stdout):

- `invoke` / `invoke-agentcore` / `run-task` / `start-service` fall back to
  the command's usual "target required" error — pass the target
  explicitly instead;
- `start-api` is the exception: bare in a non-TTY it serves **every**
  discovered API (its serve-all default needs no prompt), so scripts
  keep working unchanged. Pass one or more positional targets to serve a
  specific subset.

Ctrl+C / Esc at the prompt aborts with exit code 130 and no error noise.
`list` has no picker (it always lists everything).

## `cdkl list` (discover runnable targets)

`cdkl list` (alias `cdkl ls`) synthesizes the CDK app and prints every
target the other subcommands can run, grouped by command. Most of the
time you do not need it — running a command with no target opens an
interactive picker (see the "Interactive target selection" section
above). Reach for `list` to browse what exists, or to grab the exact
target string for a script.

Each target is printed by its CDK display path (the recommended,
readable target form). API targets additionally show their surface kind
(`HTTP API v2`, `REST API v1`, `Function URL`, `WebSocket`) in
parentheses, so the API group's otherwise-similar paths are easy to tell
apart. Pass `-l` / `--long` to additionally print the stack-qualified
logical ID (`<Stack>:<LogicalId>`) on an indented line beneath each path —
useful for the SAM-style logical-ID form or for any resource without an
`aws:cdk:path`.

It needs no Docker. It synthesizes the app — which may perform context
lookups, and (like every command) honors `--role-arn` / `CDKL_ROLE_ARN`
by assuming that role first — and otherwise accepts only the
[common flags](#common-flags) (`--app` / `--output` / `--context` /
`--profile` / `--role-arn` / `--verbose`). There is no `<target>`
argument; the command always lists the whole app. Only the list is
written to stdout; the `Synthesizing...` status and toolkit synth
messages go to stderr, so `cdkl list | ...` stays clean.

```text
$ cdkl list

Lambda Functions  ->  cdkl invoke <target>
  MyStack/ItemsHandler

APIs  ->  cdkl start-api [target...]
  MyStack/MyHttpApi  (HTTP API v2)

ECS Services  ->  cdkl start-service <target...>
  MyStack/WebService

ECS Task Definitions  ->  cdkl run-task <target>
  MyStack/WebTask

AgentCore Runtimes  ->  cdkl invoke-agentcore <target>
  MyStack/ChatAgent

Application Load Balancers  ->  cdkl start-alb <target...>
  MyStack/WebAlb
```

```text
$ cdkl list -l
...
Lambda Functions  ->  cdkl invoke <target>
  MyStack/ItemsHandler
      MyStack:ItemsHandlerFB09CCF4
...
```

Categories with no matching resources are omitted. The `APIs` group
covers every surface `start-api` can serve — REST v1, HTTP API v2,
Function URLs, and WebSocket APIs. A Function URL is shown under its
backing Lambda's display path (and logical ID, with `-l`), because that
is how `start-api` addresses a Function URL target (so the same row may
also appear under `Lambda Functions`, where `invoke` runs it directly).

## `cdkl invoke` (run Lambda functions locally)

`cdkl invoke <target>` runs a Lambda function from a CDK app on the
developer's machine, inside a Docker container that bundles the AWS
Lambda Runtime Interface Emulator (RIE). Modeled on `sam local invoke`
but reusing cdk-local's synthesis / asset / construct-path plumbing.

The first invocation pulls the Lambda base image
(`public.ecr.aws/lambda/nodejs:<version>`,
`public.ecr.aws/lambda/python:<version>`,
`public.ecr.aws/lambda/ruby:<version>`,
`public.ecr.aws/lambda/java:<version>`,
`public.ecr.aws/lambda/dotnet:<version>`, or
`public.ecr.aws/lambda/provided:<al2|al2023>` — ~600MB for the
language-specific images, ~50MB for the OS-only `provided.*`);
subsequent invocations reuse the cached image. Pass `--no-pull` to skip
the `docker pull` round-trip.

Supported runtimes: `nodejs18.x` / `nodejs20.x` / `nodejs22.x` /
`nodejs24.x` / `python3.11` / `python3.12` / `python3.13` /
`python3.14` / `ruby3.2` / `ruby3.3` / `java8.al2` / `java11` /
`java17` / `java21` / `dotnet6` / `dotnet8` / `provided.al2` /
`provided.al2023`. The deprecated `go1.x` runtime is rejected with a
migration pointer to `provided.al2023`. Java, .NET, and `provided.*`
are **asset-backed only** — inline `Code.ZipFile` is rejected because
the Handler shape names a compiled artifact.

**Container Lambdas** — `lambda.DockerImageFunction(...)` /
`Code.ImageUri` is supported in addition to ZIP Lambdas. cdk-local reads
the function's local `Dockerfile` from `cdk.out` (via the asset manifest
keyed off the `:<hash>` suffix on `Code.ImageUri`) and runs `docker
build` locally, then `docker run` against the resulting image. When no
asset matches (typically: invoking a stack deployed elsewhere),
cdk-local falls back to `docker pull` from ECR with cross-account /
cross-region support: it auto-detects cross-account from
`sts:GetCallerIdentity`, builds the ECR client for the URI's region,
and (when `--ecr-role-arn <arn>` is passed) issues `sts:AssumeRole` to
pick up permissions in the target account. `Architectures: [x86_64]`
(default) and `[arm64]` are honored via `--platform linux/amd64` /
`linux/arm64` on both the build and the run. The image runs under a Lambda
Runtime Interface Emulator that cdk-local mounts into it, so an image on a
non-AWS base, one with no emulator of its own, is invoked too; see
[Images without the Runtime Interface Emulator](local-emulation.md#images-without-the-runtime-interface-emulator).

### Target resolution

The positional `<target>` accepts two forms:

- **CDK display path** — `MyStack/MyApi/Handler`. An L2 path resolves
  to the synthesized L1 child (`MyStack/MyApi/Handler/Resource`).
- **Stack-qualified logical ID** — `MyStack:MyApiHandler1234ABCD`. The
  colon is unambiguous because logical IDs cannot contain `/` or `:`.

Single-stack apps may omit the stack prefix entirely: `cdkl invoke
MyHandler` is valid when the app contains exactly one stack — counting the
stacks inside a `cdk.Stage`, so one top-level stack plus a Stage is a
multi-stack app.

**Stacks under a `cdk.Stage`** are enumerated like top-level ones, at any
nesting depth, and are addressed by their hierarchical display path:
`MyStage/Api/Handler`, or `Outer/Inner/Api/Handler` for a Stage inside a
Stage. A path-form target's stack is the stack whose display path (or physical
name) followed by `/` is the LONGEST prefix of the target — never just its
first segment, which is the Stage id — so `MyStage/Api` never claims
`MyStage/ApiV2/...`. The colon form takes the physical name
(`MyStage-Api:Handler1234ABCD`). A stack pattern (`--stack`, a target's head)
matches the display path with `*` inside one segment and `**` across segments
(`'MyStage/*'`), else a stack's exact physical name; when two stacks share a
physical name (one Stage deployed to two accounts), that name is ambiguous and
refused, and the display path picks one. This is the same rule cdkd applies, so
`cdkd local` and `cdkl` resolve a target to the same stack.

**Resources inside a CDK `NestedStack`** are reached like the parent's own,
at any nesting depth: by construct path (`MyStack/MyNested/Handler`, or
`MyStack/MyNested/Deeper/Handler`), or by the parent's name and the logical
ID in the nested template (`MyStack:Handler1234ABCD`). A nested stack is not
a separate stack for selection: a stack with nested stacks is still a
single-stack app, and selecting the parent (`--stack MyStack`) also selects
its nested stacks, so `start-api` serves an API declared in one. Messages
name a nested stack `<parent>~<logical id>`. Under a state source, a value the
parent passes in (a nested template parameter, which is how CDK hands a parent
resource to a nested stack) resolves from the parent's deployed stack, and
`--from-cfn-stack` reads the deployed nested stack through its parent;
`--from-cfn-stack <name>` names the top-level stack.

When the target does not match anything, the error lists every Lambda
in the resolved stack and its nested stacks so the user can copy/paste a
valid one.

### Options

| Option | Default | Description |
| --- | --- | --- |
| `-e, --event <file>` | `{}` | JSON event payload file. |
| `--event-stdin` | off | Read event JSON from stdin (mutually exclusive with `--event`). |
| `--env-vars <file>` | — | JSON env-var overrides, SAM-compatible shape: `{"LogicalId":{"KEY":"VALUE"}}` plus an optional top-level `"Parameters"` block applied to every invoke. `null` clears a key. |
| `--no-pull` | off | Skip `docker pull`. Semantics differ by code path: **ZIP Lambdas** — skip pulling the public Lambda base image. **Container Lambdas, local-build path** — no-op (`docker build`'s default does not refresh the FROM cache). **Container Lambdas, ECR-pull fallback** — skip `docker pull` AND error if the image is not in the local cache. **Either kind of container Lambda** — also skip pulling `public.ecr.aws/lambda/provided:al2023`, which the mounted Runtime Interface Emulator is copied out of. |
| `--no-build` | off | Skip `docker build` on the **Container Lambdas, local-build path** (`Code.ImageUri`). Requires the deterministic tag to already be in the local docker registry from a prior `cdkl invoke`; errors clearly when missing. No-op for ZIP Lambdas and the ECR-pull fallback. Compatible with `--no-pull`. |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before authenticating against ECR on the **Container Lambdas, ECR-pull fallback** path. Issues `sts:AssumeRole` via the CLI's resolved credentials (honoring `--profile`) and uses the resulting temp creds for `ecr:GetAuthorizationToken` + `docker pull`. Required for cross-account pulls when the caller's identity does not already have direct cross-account access. No-op when `--no-pull` is set. |
| `--debug-port <port>` | off | Set `NODE_OPTIONS=--inspect-brk=0.0.0.0:<port>` and publish the port; attach a Node debugger to step through the handler. The handler waits until a debugger attaches: while this flag is set the function `Timeout` is lifted to 36000 seconds (in the container and on the host-side invoke deadline, as SAM CLI does), so a 3 s function is not reset before you attach. |
| `--container-host <host>` | `127.0.0.1` | Host to bind the RIE port to. |
| `--assume-role [arn]` | off | STS-assume the deployed function's execution role and forward the resulting temp credentials to the container, so the handler runs under the deployed role's narrow permissions instead of the developer's typically-admin shell credentials. Three forms: (1) `--assume-role <arn>` assumes the explicit ARN (precedence wins); (2) `--assume-role` (bare) auto-resolves the function's `Properties.Role` from the active state source (requires `--from-cfn-stack` or a host-provided extension); (3) `--no-assume-role` explicitly opts out. Off by default — when omitted, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` are passed through unchanged (SAM-compatible default; the region follows the container `AWS_REGION` order below), and with none in the environment the host's default credential chain fills them. STS failures degrade to a warn + dev-creds fallback. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--layer-role-arn <arn>` | — | Role to `sts:AssumeRole` before calling `lambda:GetLayerVersion` on every literal-ARN entry in `Properties.Layers`. Use only when the dev credentials cannot read the layer — typically cross-account layers. AWS-published public layers (e.g. Lambda Powertools) are readable from every account and need no role. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack via `ListStackResources` and substitute `Ref` / `Fn::ImportValue` placeholders in env vars with the deployed physical IDs / exports. Use for CDK apps deployed via the upstream CDK CLI (`cdk deploy`). Bare form uses the resolved stack name; pass an explicit value when the CFn stack name differs. `Fn::GetAtt` is read from the deployed resource through Cloud Control; what that cannot answer in the Lambda's OWN env is recovered from the deployed function's resolved `Environment.Variables` via `lambda:GetFunctionConfiguration`. See [CloudFormation-driven env recovery](#cloudformation-driven-env-recovery---from-cfn-stack) below. |
| `--stack-region <region>` | — | Region of the state record to read. Drives the CFn client region when `--from-cfn-stack` is set. |

Plus the [common flags](#common-flags): `-a/--app`, `--output`,
`-c/--context`, `--profile`, `--role-arn`, `--verbose`, `-y/--yes`.

### Environment variables

Template `Properties.Environment.Variables` entries:

- **Literal values** (string / number / boolean) are passed through as-is.
- **Intrinsic-valued entries** (`Ref` / `Fn::GetAtt` / `Fn::Sub` /
  `Fn::Join`, plus the `${AWS::AccountId}` / `${AWS::Region}` /
  `${AWS::Partition}` / `${AWS::URLSuffix}` / `${AWS::StackName}` pseudo
  parameters) need a
  state source (and a single `sts:GetCallerIdentity` for
  `${AWS::AccountId}`) to resolve. Without a state source, cdk-local
  emits a warning naming the variable and **drops** it (rather than
  silently substituting garbage); pass `--from-cfn-stack` (see below)
  to recover deployed values, or override intrinsics via `--env-vars`.
- **CloudFormation dynamic references** (`{{resolve:secretsmanager:...}}`,
  `{{resolve:ssm:...}}`, `{{resolve:ssm-secure:...}}`) — whether written
  literally, produced by substituting an intrinsic such as CDK's
  `secret.secretValueFromJson('password')`, or handed back by a cross-stack
  `Fn::ImportValue` / `Fn::GetStackOutput` — are resolved before the
  container starts, the way CloudFormation resolves them at deploy time:
  `secretsmanager:GetSecretValue` (honouring the `SecretString` / json-key /
  version-stage / version-id segments) or `ssm:GetParameter`
  (`WithDecryption` for `ssm-secure`, and an `ssm` `:<version>` suffix),
  with your credentials (`--profile` included). The region is the
  reference's own when it is an ARN, else the producing stack's for a
  cross-stack value, else the region of the stack that owns the env. A
  missing permission or a missing secret / parameter fails the command with
  an error naming the reference and the permission — the token is never
  passed through. The resolved value is kept off the `docker run` argv and
  out of every log line. An `--env-vars` override of the variable skips the
  lookup (for an ECS task, only for a same-stack value: a cross-stack one is
  substituted before the task's overrides apply). The same rule applies to
  every command's container env (Lambda, AgentCore, ECS `Environment`). A
  value `--from-cfn-stack` recovers from the deployed function's own
  `Environment.Variables` is kept off the argv the same way when its template
  value MAY be a secret: it is, or contains anywhere (inside `Fn::Join` /
  `Fn::Sub` too), a `{{resolve:...}}` reference, an `Fn::ImportValue` /
  `Fn::GetStackOutput`, a `Ref` to a `NoEcho` parameter, or a `Fn::GetAtt`
  on a secret-capable attribute (a credential-looking name, every
  credential-valued attribute in the service spec such as
  `AWS::IAM::AccessKey.SecretAccessKey` or `AWS::IVS::StreamKey.Value`, any
  custom-resource attribute, a nested stack's `Outputs.*`). Under
  `CDK_DOCKER=finch` on macOS / Windows such a value is refused like any
  other secret unless `CDKL_ALLOW_SECRETS_ON_ARGV=1` (see
  [finch on macOS and Windows](local-emulation.md#finch-on-macos-and-windows)).
  Any other recovered value (an ARN or endpoint `Fn::GetAtt`, a `Ref` to an
  ordinary parameter) is configuration and stays inline. A
  reference in an ECS `Command` / `EntryPoint` / health-check command is
  refused rather than resolved, because the value would land on the
  `docker run` command line — move it into `Environment` or `Secrets`.

Standard Lambda runtime env vars are always set:
`AWS_LAMBDA_FUNCTION_NAME`, `AWS_LAMBDA_FUNCTION_MEMORY_SIZE`,
`AWS_LAMBDA_FUNCTION_TIMEOUT`, `AWS_LAMBDA_FUNCTION_VERSION`,
`AWS_LAMBDA_LOG_GROUP_NAME`, `AWS_LAMBDA_LOG_STREAM_NAME`. The
handler's `context.*` fields look real.

### `--env-vars` override keys

Each top-level JSON key in an `--env-vars` file picks which target to
overlay. The matching rules differ between Lambda / AgentCore (whose
construct path and logical ID both identify a single env block) and
ECS (whose env block lives inside a container element of the
TaskDefinition, not at the resource level):

| Target | Key shape | Match rule |
| --- | --- | --- |
| Every target | `Parameters` | Reserved literal; applied first to every container before any per-target overlay |
| Lambda / AgentCore Runtime | CDK construct path (e.g. `MyStack/Fn`) | Compared against the resource's `Metadata['aws:cdk:path']`; prefix-matched so `MyStack/Fn` also catches the synthesized `MyStack/Fn/Resource` |
| Lambda / AgentCore Runtime | CloudFormation logical ID (e.g. `MyStackFn1A2B3C`) | Compared against the synthesized top-level resource key in the template; exact match |
| Lambda Web Function (`start-web-function`, a `start-cloudfront` endpoint origin) | The revision's construct path or logical ID | Matched like a Lambda function's keys against the `AWS::Lambda::WebFunctionRevision` the command runs (for an endpoint origin, the revision its weights pick) |
| ECS container | Container Name (e.g. `AppContainer`) | Compared against `ContainerDefinitions[].Name` in the synthesized TaskDefinition (= the `containerName` option of `taskDef.addContainer(id, { containerName, ... })`, or the construct id (first arg of `addContainer`) when omitted); exact match. The TaskDefinition's own CDK path / logical ID is NOT accepted — it would identify the TaskDef but not which container's env block to overlay |

`--env-vars` overlays the env block after the template's literals and
any resolved ECS `Secrets[]` have been applied. A per-target key wins
over `Parameters`. A `null` value clears the key (across every shape
above) — use the JSON literal `null`, not the string `"null"`.

`--env-vars` is composable with `--from-cfn-stack`: the latter resolves
intrinsics (`Ref` / `Fn::ImportValue` / `Fn::GetStackOutput` /
`Fn::GetAtt`) against the deployed stack first, then `--env-vars`
overlays your overrides on top.

### CloudFormation-driven env recovery (`--from-cfn-stack`)

For CDK apps deployed via the upstream CDK CLI (`cdk deploy` →
CloudFormation), use `--from-cfn-stack` to pull deployed physical IDs
and exports into the Lambda's env block: cdk-local calls
`cloudformation:ListStackResources` against the named CFn stack to
populate the per-logical-id physical-id map, then runs the substitution
engine against it.

```bash
# Bare flag — uses the CDK stack name as the CFn stack name
# (typical for CDK apps where they match).
cdk deploy MyStack
cdkl invoke MyStack/MyApi/Handler --from-cfn-stack

# Explicit CFn stack name — use when the deployed CFn stack name
# differs from the CDK display name (e.g. when CDK's `stackName`
# prop was overridden).
cdkl invoke MyStack/MyApi/Handler --from-cfn-stack MyExplicitCfnStackName

# Cross-region CFn stack — --stack-region drives the CFn client region.
cdkl invoke MyStack/MyApi/Handler --from-cfn-stack --stack-region eu-west-1

# Combine with --env-vars to override a single key (override wins).
# --env-vars takes a JSON file path; e.g. ./env.json holding
# {"Parameters":{"DEBUG":"1"}}.
cdkl invoke MyStack/MyApi/Handler --from-cfn-stack \
  --env-vars ./env.json
```

**What's resolved**: `Ref: <LogicalId>` against
`ListStackResources` (paginated — every page is walked so stacks with
more than 100 resources are fully mapped) and
`Fn::ImportValue: <ExportName>` against
`cloudformation:ListExports` (paginated, memoized for one substitution
pass). An imported value holding a secret of the exporting stack, or one
that cannot be checked, is passed value-less (`-e KEY`), not inline; the
check reads `ListStackResources`, `DescribeStacks` and `GetTemplate` on the
exporting stack (see
[Env / Secrets substitution](local-emulation.md#env--secrets-substitution---from-cfn-stack)).

**Resolution priority** (highest priority wins):

1. `--env-vars` file function-specific entry (`{LogicalId: {KEY: VALUE}}`).
2. `--env-vars` file global `Parameters` block.
3. `--from-cfn-stack` substituted intrinsic (when the flag is set AND
   the template entry was a supported intrinsic AND substitution
   succeeded).
4. `--from-cfn-stack` deployed-env fallback (the consumer function's own
   deploy-time-resolved value, for intrinsic keys step 3 could not
   resolve — see below).
5. Template literal value.

**`Fn::GetAtt` recovery**: CFn's `ListStackResources` does NOT return
per-attribute values — it only exposes `(LogicalResourceId,
PhysicalResourceId, ResourceType)` triplets — so `Fn::GetAtt` does not
resolve against the resource map. cdk-local reads each attribute a
substituted value needs back from the deployed resource through Cloud
Control `GetResource` (one read per resource, concurrent across
resources, none when no `Fn::GetAtt` is left unresolved), so e.g.
`QUEUE_ARN: Fn::GetAtt <Queue>.Arn` resolves without a manual override.
The resource is addressed by its physical ID only when that is the type's
Cloud Control identifier (from `cloudformation:DescribeType`): a type with
a composite identifier, or one identified by an ARN whose physical ID is
a name, is not read. A nested stack's `Outputs.<Name>` is read with
`DescribeStacks`; a custom resource's attributes are not readable. An
attribute the read-back cannot answer falls back to the deployed
function's already-resolved `Environment.Variables` via
`lambda:GetFunctionConfiguration` (CloudFormation resolved every intrinsic
at deploy time), which also covers `Fn::Sub` / `Fn::ImportValue` /
cross-stack `Ref` in the env block. A key neither answers (e.g. a var you
added locally since the last deploy reading a resource Cloud Control
cannot read) still warns and drops, naming the cause — override via
`--env-vars`. A credential attribute (`SecretAccessKey`, a nested stack
output, ...) is kept off the `docker run` argv, as a decrypted
`SecureString` is.

IAM permissions for the read-back: `cloudformation:DescribeType`,
`cloudformation:GetResource`, plus the read permission Cloud Control needs
for the resource type (its schema's `read` handler, e.g.
`sqs:GetQueueAttributes` for an SQS queue).

**Region handling**: the CFn client is region-bound at construction
time using the precedence `--stack-region` > `--region` > `AWS_REGION` >
`AWS_DEFAULT_REGION` > the synth-derived stack region > the `--profile`'s
configured region (`~/.aws/config`). The profile fallback means
`--from-cfn-stack --profile <p>` works against an env-agnostic stack
without an explicit `--region`, the same way `aws cloudformation
... --profile <p>` resolves region from the profile. When NONE of these
signals is set, the CLI throws with a remediation message — CFn
`ListStackResources` queries a specific region and silently
picking `us-east-1` would query the wrong stack environment.

**Failure modes**: `ListStackResources` failures (stack not found,
access denied, throttling) degrade to a per-key warn + drop.
`ListExports` failures only affect `Fn::ImportValue` resolution;
same-stack `Ref` substitutions still succeed because they only need
the `ListStackResources` result.

**Auto-assume execution role**: when `--from-cfn-stack` is paired with
bare `--assume-role` (no ARN argument), cdk-local resolves the
function's `Properties.Role` from the loaded state and STS-assumes that
role automatically — no manual ARN lookup required. Pass
`--no-assume-role` to explicitly opt out; pass `--assume-role <arn>`
to override the resolved ARN with an explicit one. STS failures
(insufficient permissions / trust-policy mismatch) degrade to a warn
+ dev-creds fallback — this is a developer-loop tool, not a security
boundary.

### Asset resolution

**ZIP Lambdas**: cdk-local uses the CDK-blessed
`Metadata['aws:asset:path']` hint on each Lambda's CFn resource (the
same source SAM uses) to find the local unzipped asset directory under
`cdk.out`, and bind-mounts it at `/var/task` read-only. `Code.ZipFile`
(inline) functions are materialized to a tmpdir using the file path
implied by the function's `Handler` property (`index.handler` →
`tmpdir/index.js`).

**Where the hint may point.** The value comes from the assembly, so
`cdkl invoke` and `cdkl start-api` judge it the same way:

- A RELATIVE value that resolves outside the app's output directory
  (`../../somewhere`) is REFUSED. No `cdk synth` emits that shape.
- An ABSOLUTE value is ACCEPTED, and a WARNING names the directory when
  it lies outside that output directory — including when it gets there
  through a symbolic link. `cdk synth --no-staging` emits exactly this
  (the asset's absolute source directory), so refusing it would reject
  the output of a documented CDK flag. The warning exists because the
  directory is bind-mounted into the container, where the assembly's
  own code can read it: if you did not synthesize with `--no-staging`,
  treat that assembly as untrusted.

The bound is the APP's output directory, not the directory the stack's
own asset manifest sits in, so a Lambda under a `cdk.Stage` — whose
manifest lives in `cdk.out/assembly-<Stage>/` while its asset is staged
into `cdk.out/` — resolves normally.

Pointing `--app` at a Stage SUB-assembly (`--app cdk.out/assembly-MyStage`)
keeps working. cdk-local recognises that layout and bounds the assembly at the
app's output directory — the real root — rather than at the directory you
named, so the Stage's own assets, staged one level above by `cdk synth`,
resolve. A directory merely *named* `assembly-*` is not treated that way: its
parent has to be an assembly too.

You rarely need that route: cdk-local enumerates a Stage's stacks from the
app output directory, so `cdkl invoke MyStage/Api/Handler` against the app
reaches the same Lambda.

**Asset-manifest paths** (`<stack>.assets.json`) are held to the same bound
wherever cdk-local reads one — a Docker build context, a `source.executable`
working directory, a `start-cloudfront` `BucketDeployment` source, an AgentCore
`fromCodeAsset` bundle, a `--watch` soft-reload source. A value leaving the
output directory through `..` or a symbolic link is REFUSED when the value is
RELATIVE. An ABSOLUTE value outside it is ACCEPTED with a warning at the
`start-cloudfront` S3 origin only as a `cdk synth --no-staging` source folder —
a directory inside your project (the git work tree holding the output
directory, or a current directory that contains it) not under a credential or
version-control directory — and refused otherwise; hidden entries in such a
folder are not served, except `/.well-known/`. It is REFUSED at a container
image's soft-reload source. BuildKit options
pointing outside the assembly are forwarded with a warning. Full rules:
[local-emulation.md](local-emulation.md#asset-manifest-paths).

### Lambda Layers

Same-stack `AWS::Lambda::LayerVersion` references in
`Properties.Layers` are resolved automatically and bind-mounted at
`/opt` (read-only) inside the container:

1. cdk-local walks `Properties.Layers` left-to-right.
2. Each entry must be `{Ref: '<LayerLogicalId>'}` or `{Fn::GetAtt:
   ['<LayerLogicalId>', 'Ref']}` pointing at an
   `AWS::Lambda::LayerVersion` resource in the same stack. The layer's
   `Metadata['aws:asset:path']` is read the same way Lambda code is
   located.
3. cdk-local produces a single bind mount at `/opt`:
   - **Single layer**: the layer's asset dir is bind-mounted directly
     (no copy).
   - **Multiple layers**: each layer's contents are copied into a
     freshly-allocated tmpdir IN ORDER (later layers overwrite earlier
     files); the merged tmpdir is then bind-mounted at `/opt` and
     removed in the cleanup path. Mirrors AWS Lambda's actual runtime
     behavior — **last layer wins on file collision**.

**Literal-ARN layer entries** (`arn:aws:lambda:...`) are also
supported: cdk-local calls `lambda:GetLayerVersion` against the literal
ARN, downloads the layer ZIP from the returned signed URL, extracts to
a tmpdir, and bind-mounts it on the same merged `/opt` path as
same-stack refs. Cross-account layers may require `--layer-role-arn
<arn>` to assume a role with `lambda:GetLayerVersion` permission;
AWS-published public layers (e.g. Lambda Powertools) need no role.

**Container Lambdas** (`Code.ImageUri`): the `Layers` property is
silently ignored — matches AWS behavior, since container images bake
their layers at build time and AWS rejects `Layers` on container
Lambdas at deploy time.

### Ephemeral storage (`/tmp` cap)

When a Lambda's template declares `Properties.EphemeralStorage.Size`,
`cdkl invoke` adds `--tmpfs /tmp:rw,size=<N>m` to the `docker run`
command so the container's `/tmp` is a memory-backed filesystem capped
at the templated value. Handlers that exceed the deployed cap fail
locally with `ENOSPC` the way they would on AWS, and handlers that
detect free space via `statvfs` / `df` see the configured cap rather
than the host's overlay-fs.

Applies to both ZIP and IMAGE (container) Lambdas. Container Lambdas
get an `[info]` log line at startup so users notice the `/tmp`
override on top of whatever their Dockerfile placed there.

When `EphemeralStorage` is absent, no `--tmpfs` is emitted and the
container's `/tmp` is whatever the base image provides. Templates over
the AWS 10240 MiB (10 GiB) ceiling hard-error at resolve time.

The same cap applies to `cdkl start-api`'s warm container pool — each
cold-started container for a Lambda with `EphemeralStorage` gets the
same sized `/tmp`.

### `cdkl invoke` exit codes

- `0` — RIE answered, regardless of whether the handler returned a
  success payload OR an error payload. Lambda-style: a thrown handler
  produces a 200 with an error structure on AWS, and we mirror that.
- `1` — cdk-local-side errors before/after the handler ran: Docker not
  installed, image pull failed, target not found, RIE port unreachable
  after the readiness window, container exited before responding.
- `130` / `143` — stopped by `^C` (SIGINT) / SIGTERM. Both remove the Lambda
  container (named `cdkl-invoke-<pid>-<random>`) and the temp dirs first,
  whenever the signal lands: during synth or the image step nothing has
  started, and a signal during `docker run` waits for it and removes what it
  started. A second signal waits for that; a third exits at once and skips it.

## `cdkl invoke-agentcore` (run Bedrock AgentCore Runtime agents locally)

`cdkl invoke-agentcore <target>` runs an `AWS::BedrockAgentCore::Runtime`
agent container locally and invokes it once over its protocol contract. It
resolves the runtime, pulls / builds its container, starts it, waits for it
to become ready, sends one request, prints the response, and tears the
container down. The exact contract depends on `ProtocolConfiguration`:

- **HTTP** (default) — starts on port 8080, waits for `GET /ping` to return
  a 2xx, then POSTs the event to `POST /invocations` (with the session-id
  header) and prints the response body.
- **MCP** — starts on port 8000, then speaks the Model Context Protocol over
  Streamable HTTP at `POST /mcp`: see [MCP protocol](#mcp-protocol) below.
- **A2A** — starts on port 9000, then speaks Agent2Agent JSON-RPC 2.0 at
  `POST /` (the root). One JSON-RPC round-trip per invocation; default
  method is `agent/getCard` (the agent's discovery card). See
  [A2A protocol](#a2a-protocol) below.
- **AGUI** — starts on port 8080 (the AG-UI wire reuses the HTTP container
  port), serves SSE on `POST /invocations` and a bidirectional WebSocket on
  `/ws`. Routes through the same client path as HTTP — the SSE / WS
  handlers stream the AG-UI typed event envelope to stdout transparently
  (pipe through `jq` for pretty-printing). See [AGUI protocol](#agui-protocol)
  below.

This is the same request/response loop AgentCore runs in the cloud,
exercised locally before deploy. It supports the **container artifact**
(`AgentRuntimeArtifact.ContainerConfiguration.ContainerUri`) and the
**CodeConfiguration** managed-runtime artifact (`fromCodeAsset` AND `fromS3`,
built from source — see [CodeConfiguration](#codeconfiguration-managed-runtime)
below) on all four protocols. The agent's own calls to AWS managed
services (Bedrock models, memory, etc.) go to real AWS — credentials are
injected exactly like `cdkl invoke` (see below).

The container image is resolved like a container Lambda: a local cdk.out
asset (the `fromAsset` / Dockerfile path) is built with `docker build`;
otherwise an ECR URI is pulled (`--ecr-role-arn` for cross-account
registries), and a plain registry URI is `docker pull`ed.

### CodeConfiguration (managed runtime)

A `CodeConfiguration` artifact ships source + an `EntryPoint` + a `Runtime`
instead of a container — AWS runs it on a managed runtime whose entrypoint
self-serves the same HTTP (or MCP) contract (typically via the
`bedrock-agentcore` SDK). cdk-local replicates that with a **local from-source
build**: it gets the bundle source, generates a Dockerfile for the runtime's
base image (`PYTHON_3_10`-`PYTHON_3_14` → `python:3.x-slim`, `NODE_22` →
`node:22-slim`), runs the `EntryPoint` **as-is**, then drives the started
container with the same protocol client as a container artifact.

The build does **not** install dependencies, because the AWS managed runtime
does not either: dependencies must be **vendored into the bundle** at deploy
time (e.g. `uv pip install --python-platform aarch64-manylinux2014 --target
<bundle>`), and the runtime resolves them from the bundle's search path.
Running the bundle as-is keeps local behavior faithful to deployed — a bundle
that forgot to vendor its deps fails locally (`ModuleNotFoundError`) the same
way it fails on AWS, instead of passing locally only because a local install
papered over it. When a bundle declares a dependency manifest
(`requirements.txt` / `pyproject.toml` for Python, `package.json` for Node)
without vendored dependencies present, cdk-local logs a warning with the
vendoring recipe.

Both bundle shapes are supported:

- **`fromCodeAsset`** (a CDK-managed local code asset) — read straight from
  `cdk.out`.
- **`fromS3`** (a pre-existing S3 object) — the bundle ZIP is downloaded from
  `Code.S3` and extracted to a temp dir, then built the same way. The download
  uses the resolved region (`--stack-region` / `--region` / env / the stack's
  region) and credentials (`--assume-role` STS temp creds when set, else
  `--profile` / the default chain). The S3 read needs credentials that can
  `s3:GetObject` the bundle object. `Code.S3.Bucket` may be either a literal
  bucket name OR an intrinsic resolved against `--from-cfn-stack` state — the
  same set of intrinsics env-var substitution supports: `Ref` (same-stack
  bucket), `Fn::ImportValue` (CloudFormation export), `Fn::GetStackOutput`
  (cdk-local cross-stack output). Without `--from-cfn-stack`, an intrinsic
  bucket fails fast with an actionable error.

`--no-build` reuses the previously-built image tag.

### Target resolution

Same target syntax as every other command — a CDK display path
(`MyStack/ChatAgent`) or a stack-qualified logical ID
(`MyStack:ChatAgent1234ABCD`); single-stack apps may omit the stack
prefix ([a `cdk.Stage` stack counts](#target-resolution)). Omit the target in a TTY to pick from a list.

### Options

| Option | Default | Description |
| --- | --- | --- |
| `-e, --event <file>` | `{}` | JSON event payload file POSTed to `/invocations`. |
| `--event-stdin` | off | Read the event JSON from stdin instead of a file (mutually exclusive with `--event`). |
| `--env-vars <file>` | — | JSON env-var overrides, SAM-compatible shape: `{"LogicalId":{"KEY":"VALUE"}}` plus an optional top-level `"Parameters"` block. `null` clears a key. |
| `--session-id <id>` | random UUID | Value for the `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` request header. |
| `--ws` | off | Stream over the HTTP-protocol agent's bidirectional `/ws` WebSocket endpoint (on 8080) instead of `POST /invocations`. Sends `--event` as the first frame and prints every received frame to stdout until the agent closes. **TTY auto-detect**: when stdin is a TTY (real terminal), additionally reads stdin lines as follow-up text frames so each typed line becomes one WS frame — multi-turn REPL by default (Ctrl-D to end). When stdin is NOT a TTY (piped / redirected / CI), only the initial frame is sent — one-shot. Force one-shot in a TTY with `cdkl ... --ws </dev/null`. See [WebSocket transport](#websocket-transport---ws) below. Ignored for an MCP runtime. |
| `--bearer-token <jwt>` | — | Bearer JWT this command **supplies** as the outbound client when the runtime declares a `customJwtAuthorizer` — `cdkl invoke-agentcore` is the local-dev caller, so it always presents this token to its own invocation. Verified against the runtime's OIDC discovery URL (signature / `iss` / `exp` / audience) before the container starts, then forwarded to `/invocations` (or the `/ws` upgrade) as `Authorization: Bearer <jwt>`. Contrast with `cdkl start-alb --bearer-token` where the role flips: that command **receives** inbound requests and injects this token only as a default-when-missing fallback. |
| `--no-verify-auth` | off (verify on) | Skip inbound JWT verification even when the runtime declares a `customJwtAuthorizer` (local-dev escape hatch). A `--bearer-token`, if given, is still forwarded. |
| `--sigv4` | off | Sign the `/invocations` POST with AWS SigV4 (service `bedrock-agentcore`) using the resolved credentials — the same `Authorization: AWS4-HMAC-SHA256 ...` + `X-Amz-*` headers the cloud receives when the runtime declares no `customJwtAuthorizer`. Opt-in: default unsigned. Mutually exclusive with `--bearer-token`; ignored on a JWT-protected runtime. See [Inbound SigV4 (`--sigv4`)](#inbound-sigv4---sigv4) below. |
| `--platform <platform>` | from `CpuConfigurations` | `docker --platform` for the agent container, used for BOTH the image build (container asset, `CodeConfiguration` from-source build, ECR / registry pull) and `docker run`. When omitted it follows the runtime's `CpuConfigurations[0].Architecture`: `X86_64` -> `linux/amd64`, `ARM64` -> `linux/arm64`; absent (the AWS default) -> `linux/arm64`; a value that is not a literal (`Ref`, `Fn::If`, an unknown string) -> `linux/arm64` with a warning naming the runtime. An explicit `--platform` always wins. Re-resolved on every `--watch` reload, so an edited `Architecture` is followed (a soft reload whose platform changed becomes a rebuild). The local image tags include the architecture, so `--no-build` never reuses an image built for the other one. Contrast `cdkl invoke` / `cdkl start-api`, where the architecture is inferred per-Lambda from `Architectures: [x86_64\|arm64]` (no `--platform` flag at all), and `cdkl run-task` / `start-service` / `start-alb`, where it is inferred from `RuntimePlatform.CpuArchitecture` on the task definition. |
| `--no-pull` | off | Skip `docker pull` (use the cached image). No-op for the local-build path. |
| `--no-build` | off | Skip `docker build` on the local-asset path (reuse the previously-built tag). No-op for the ECR / registry pull paths. |
| `--container-host <host>` | `127.0.0.1` | Host to bind the agent's published port to. |
| `--timeout <ms>` | `120000` | Per-request timeout in milliseconds. Applied to `POST /invocations`, `POST /mcp`, and the `/ws` open-to-close window. Raise this for long-running agent calls that exceed the default. |
| `--watch` | off | Re-synth + reload the agent container on CDK source changes. Only meaningful with the long-running `--ws` session path: the single-shot HTTP `POST /invocations`, MCP `POST /mcp`, and A2A `POST /` paths run once and exit, so `--watch` is logged as a one-line WARN there and the single shot proceeds normally. The per-firing classifier shared with `start-service` / `start-alb` decides `'rebuild'` vs `'soft-reload'`: source-only edits on an interpreted-language handler (Node / Python / Ruby / shell) `docker cp` + `docker restart` the running container, Dockerfile / dependency / compiled-source / ambiguous edits SIGTERM the old container and rebuild from scratch. The active `/ws` socket is closed cleanly on every reload firing (AgentCore has no protocol-defined mid-session container handoff) so the next session connects to the rebuilt container — the honest local-dev semantic. Honors `cdk.json`'s `watch.include` / `watch.exclude` globs. |
| `--assume-role [arn]` | off | Assume an execution role and forward STS temp creds. `--assume-role <arn>` uses the explicit ARN; bare `--assume-role` uses the runtime's `RoleArn` when it is a literal ARN, else resolves it from `--from-cfn-stack` state; `--no-assume-role` opts out. Off by default forwards the developer's shell credentials. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--ecr-role-arn <arn>` | — | Role to assume before authenticating against ECR for cross-account / centralized registries. |
| `--from-cfn-stack [name]` | — | Read a deployed CloudFormation stack via `ListStackResources` and substitute `Ref` / `Fn::ImportValue` in env vars with the deployed physical IDs / exports, resolve a same-stack `AWS::ECR::Repository` ContainerUri to the deployed image, and resolve `AWS::SSM::Parameter::Value` env values (decrypted `SecureString` values are kept off the `docker run` argv; under `CDK_DOCKER=finch` on macOS / Windows they are refused unless `CDKL_ALLOW_SECRETS_ON_ARGV=1`, see [finch on macOS and Windows](local-emulation.md#finch-on-macos-and-windows)). Bare form uses the resolved stack name. |
| `--stack-region <region>` | — | Region of the state record to read; the CFn client region for `--from-cfn-stack`. |

### Credentials

The agent reaches real AWS via the standard SDK credential chain inside
the container. Precedence matches `cdkl invoke`: `--assume-role` (STS
temp creds) wins, otherwise the developer's shell credentials are
forwarded, overlaid with `--profile` when set (and the bind-mounted
shared-credentials file so `fromIni({ profile })` resolves).

Bare `--assume-role` (no ARN) uses the runtime's `RoleArn` when it is a
literal ARN; when it is an intrinsic (the common L2 case — `Fn::GetAtt` to
an auto-created role), the execution-role ARN is resolved from
`--from-cfn-stack` state where available (a role whose ARN is not in the
state record falls back to dev creds with a warning).

### Inbound JWT auth (`customJwtAuthorizer`)

When the runtime declares an `AuthorizerConfiguration.CustomJWTAuthorizer`,
`cdkl invoke-agentcore` enforces it the way AgentCore does in the cloud —
before the container starts:

- **No `--bearer-token`** → rejected (AgentCore returns 401). Pass a token,
  or `--no-verify-auth` to skip for local dev.
- **`--bearer-token <jwt>`** → the token is verified against the runtime's
  OIDC discovery URL: the discovery document is fetched for its `issuer` +
  `jwks_uri`, then the JWT's RS256 signature, `iss`, `exp`, audience,
  `allowedScopes`, and `customClaims` are checked:
  - **Audience** — `aud` (ID tokens) or `client_id` (access tokens) must
    match the `allowedAudience` ∪ `allowedClients` allowlist.
  - **`allowedScopes`** — the token's `scope` claim (OAuth space-separated
    string, or an array) must include EVERY required scope.
  - **`customClaims`** — every declared rule must hold against the token's
    matching claim:
    - `STRING` + `EQUALS` — claim string-equals the configured value;
    - `STRING_ARRAY` + `CONTAINS` — claim array includes the configured
      value;
    - `STRING_ARRAY` + `CONTAINS_ANY` — claim array shares at least one
      entry with the configured list.

  An invalid token is rejected (AgentCore returns 403); a valid one is
  forwarded to `/invocations` (or the `/ws` upgrade) as
  `Authorization: Bearer <jwt>`.
- **Discovery URL / JWKS unreachable** → falls back to pass-through (accept +
  warn), the same offline-dev trade-off `cdkl start-api` makes for
  unreachable Cognito JWKS. Scope / custom-claim verification does NOT run on
  the pass-through path — every Bearer token is accepted. The warn re-emits
  every 5 minutes per URL (#247) so a long-running session keeps surfacing
  the degraded state instead of silently accepting tokens for the rest of
  the run.
- **`--no-verify-auth`** → skips verification entirely; a `--bearer-token`,
  if given, is still forwarded.
- **Intrinsic settings** — a Cognito-backed authorizer synthesizes its
  `DiscoveryUrl` as an `Fn::Join` over the pool and its `AllowedClients` as
  `Ref <UserPoolClient>`; `--from-cfn-stack` resolves both from the deployed
  stack and the authorizer is enforced as above. Without a state source (or
  for an `AuthorizerConfiguration` that is an `Fn::If`) the runtime is
  served WITHOUT inbound JWT verification and a warning names the runtime,
  its inbound endpoints and the unresolved setting. An `AllowedAudience` /
  `AllowedClients` entry that alone stays unresolved skips the audience /
  client check (warned); signature, issuer and expiry are still verified.

### Inbound SigV4 (`--sigv4`)

In the cloud, an AgentCore Runtime that declares no `customJwtAuthorizer`
authenticates inbound `/invocations` requests via AWS IAM (SigV4) — the
caller signs the request and AgentCore verifies the signature against the
caller's IAM credentials. Locally the agent container has no AWS
public-key infrastructure to validate signatures against; passing
`--sigv4` opts into HEADER PARITY with the cloud so an agent that
introspects the inbound `Authorization` header (e.g. through the
`bedrock-agentcore` SDK's request context) sees the same shape it would in
production.

`--sigv4` signs the `POST /invocations` request with the resolved
credentials and forwards the full signed header set to the agent:

- `Authorization: AWS4-HMAC-SHA256 Credential=<accessKeyId>/<date>/<region>/bedrock-agentcore/aws4_request, SignedHeaders=..., Signature=...`
- `X-Amz-Date: <ISO-8601 basic>`
- `X-Amz-Content-Sha256: <body sha256 hex>`
- `X-Amz-Security-Token: <token>` (only when the credentials are STS-issued)

Credentials precedence (same chain as the rest of the command):

1. `--assume-role <arn>` → STS temp creds (warn + fall through on STS failure);
2. `--profile <name>` → profile creds (with `aws_session_token` when present);
3. shell env `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ optional
   `AWS_SESSION_TOKEN`).

With none of the above set, `--sigv4` fails fast with an actionable error.
Region resolution: `--region` / `--stack-region` / `AWS_REGION` /
`AWS_DEFAULT_REGION` / the stack's region.

`--sigv4` is mutually exclusive with `--bearer-token` (one inbound auth
per request) and is ignored on a runtime that declares a
`customJwtAuthorizer` (the JWT path takes precedence — `--sigv4` warns and
falls back to the JWT flow). The MCP and `/ws` paths are unaffected by
this flag.

### Streaming responses

(HTTP protocol.) A JSON (`application/json`) response is printed verbatim
once the request completes. A streaming SSE (`text/event-stream`) response
is written to stdout chunk-by-chunk as it arrives — so a token-streaming
agent shows incrementally, the same UX AgentCore gives in the cloud —
rather than all at once at the end. For full duplex, see the WebSocket
transport below.

### WebSocket transport (`--ws`)

An HTTP-protocol agent can also expose a bidirectional `/ws` WebSocket
endpoint on the same 8080 container (AWS supports `GET /ws` alongside
`POST /invocations` + `GET /ping`; the SDK's `BedrockAgentCoreApp`
registers it). `--ws` exercises it:

1. wait for `GET /ping`, then open `ws://<host>:8080/ws` with the
   `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header (and, for a
   protected runtime, `Authorization: Bearer <jwt>` after the same inbound
   JWT check above),
2. send `--event` (default `{}`) as the first frame,
3. print every received frame to stdout in arrival order until the agent
   closes the stream.

The over-the-wire framing on `/ws` is agent-defined — AWS pipes bytes
transparently — so `cdkl` mirrors that and does not interpret the frames.
`--ws` is HTTP-only; it is ignored (with a warning) for an MCP runtime.

### Interactive mode (TTY auto-detect)

`--ws` adapts to its stdin:

- **stdin is a TTY (real terminal)** — auto-attach a REPL on top of the
  same connection. After `--event` is sent as the first frame, each
  subsequent line you type on stdin becomes one follow-up text frame,
  until you Ctrl-D (stdin EOF) or the agent closes the WebSocket. This
  matches the deployed `/ws` endpoint's bidirectional shape: a TTY user
  gets a multi-turn session by default. Server-side close (agent closes
  the stream) ends the session early — the iterator is released and
  stdin reading stops.
- **stdin is NOT a TTY (piped, redirected, CI, `< /dev/null`)** — only
  the initial `--event` frame is sent; the client receives until the
  agent closes. The standard one-shot script-friendly shape.

```bash
# Interactive (real terminal): multi-turn REPL by default
cdkl invoke-agentcore MyChatAgent --ws --event ./open.json
# > here, each line you type becomes a follow-up WS frame
# > Ctrl-D to end

# One-shot in a TTY (force non-interactive): redirect stdin to /dev/null
cdkl invoke-agentcore MyChatAgent --ws --event ./open.json </dev/null

# CI / piped (stdin already non-TTY): one-shot by default
echo '{"prompt":"hi"}' | cdkl invoke-agentcore MyChatAgent --ws
```

`--ws` is HTTP-only; it is ignored (with a warning) for an MCP runtime.

### MCP protocol

When `ProtocolConfiguration = MCP`, the runtime's container serves the Model
Context Protocol over Streamable HTTP at `POST /mcp` on port 8000 (there is
no `GET /ping` — readiness is a successful `initialize`). `cdkl
invoke-agentcore` runs the minimal MCP session lifecycle:

1. `initialize` (retried while the container boots — this is the readiness
   wait); the server may assign an `Mcp-Session-Id` that subsequent requests
   echo,
2. `notifications/initialized`,
3. one JSON-RPC request — **`tools/list` by default**, or the
   `{"method": ..., "params": ...}` from `--event` (e.g.
   `{"method":"tools/call","params":{"name":"...","arguments":{...}}}`).

The JSON-RPC response is printed (handling both an `application/json` and a
`text/event-stream` reply). Talking to the local container is **vanilla
MCP**: the AgentCore session header and inbound OAuth bearer are managed-plane
concerns the cloud front door maps to MCP's own `Mcp-Session-Id`, so they are
not applied to a direct local `/mcp` call (`--bearer-token` / `--session-id`
are HTTP-protocol options and are ignored for MCP).

### A2A protocol

When `ProtocolConfiguration = A2A`, the runtime's container serves the
Agent2Agent JSON-RPC 2.0 contract at `POST /` (the root) on port 9000.
Unlike MCP there is no session lifecycle: each invocation is one POST that
carries the JSON-RPC request and the response is read back from the same
POST. `cdkl invoke-agentcore` POSTs the method/params from `--event`,
defaulting to `agent/getCard` (the agent's discovery card) when none is
supplied:

```bash
cdkl invoke-agentcore MyA2aAgent                                     # agent/getCard
cdkl invoke-agentcore MyA2aAgent --event ./tasks-send.json           # tasks/send
```

Where `tasks-send.json` is e.g.
`{"method":"tasks/send","params":{"id":"task-1","message":{...}}}`. The
JSON-RPC response is pretty-printed; a top-level JSON-RPC `error` exits
non-zero (matching the MCP path). Talking to the local container is
**vanilla A2A** — the AgentCore session header and inbound OAuth bearer are
managed-plane concerns layered on top in the cloud, so `--bearer-token` /
`--session-id` are HTTP-protocol options and are ignored for A2A.

### AGUI protocol

When `ProtocolConfiguration = AGUI`, the runtime's container serves the
AG-UI HTTP-compatible contract on port 8080 — SSE on `POST /invocations`,
WebSocket on `/ws`. `cdkl invoke-agentcore` routes AGUI through the same
client path as **HTTP**: it waits for `GET /ping`, POSTs `--event` to
`/invocations`, and streams the response body to stdout as it arrives. AG-UI
emits typed events (`RUN_STARTED`, `MESSAGE_CONTENT`, `RUN_FINISHED`, ...)
as one `data:` line each — pipe through `jq -c .` (or any JSON line tool)
for structured pretty-printing:

```bash
cdkl invoke-agentcore MyAguiAgent --event ./prompt.json | jq -c .
```

`--ws` / `--bearer-token` / `--no-verify-auth` / `--sigv4` all apply
unchanged — AGUI's wire is the same shape as HTTP's, so the entire HTTP
option surface carries over.

### Per-request timeout (`--timeout`)

The default per-request timeout is 120 seconds. It applies to every
transport:

- HTTP / AGUI `POST /invocations` — the streaming sink keeps writing chunks
  while the response body arrives, but the open-to-final-byte window is
  bounded by `--timeout`.
- MCP `POST /mcp` — applied to both the `notifications/initialized` POST
  and the one JSON-RPC request POST.
- A2A `POST /` — applied to the JSON-RPC POST.
- `/ws` — bounds the open-to-close window (the agent closes the stream).

Raise it for long-running agents whose response exceeds 120s:

```bash
cdkl invoke-agentcore MyAgent --event ./long-running.json --timeout 600000
```

Lower it in a CI smoke test to fail fast. The flag rejects zero, negatives,
and non-integer values pre-container.

### `cdkl invoke-agentcore` exit codes

- `0` — the agent answered with a success: a 2xx from `POST /invocations`
  (HTTP), or a JSON-RPC response with no top-level `error` (MCP).
- `1` — the agent returned a 4xx/5xx from `/invocations` or a JSON-RPC
  `error` (MCP), OR a cdk-local-side error: Docker not installed, image
  build / pull failed, target not found, the agent never became ready within
  the readiness window, or the container exited before responding.
- `130` / `143` — stopped by `^C` (SIGINT) / SIGTERM. Both remove the agent
  container first (under `--watch`, after the running reload stops), whenever
  the signal lands: a signal during synth, the image build or `docker run`
  removes whatever was already started. A second signal waits for that; a
  third exits at once (130 for SIGINT, 143 for SIGTERM) and skips it.

## `cdkl start-agentcore` (serve an AgentCore Runtime's HTTP contract + `/ws` locally)

`cdkl start-agentcore <target>` is the long-running serve counterpart of the
single-shot `cdkl invoke-agentcore`. It boots an `AWS::BedrockAgentCore::Runtime`
agent container **once** — using the **same** image / env-var / `--from-cfn-stack`
/ `--assume-role` / `--bearer-token` resolution as `invoke-agentcore` — and
keeps it **warm**, serving the agent's contract on one host port until `^C`.

This mirrors AgentCore's deployed model, where many `InvokeAgentRuntime` calls
on the same `runtimeSessionId` reuse one warm microVM — vs single-shot
`invoke-agentcore`, which boots and tears down per call. So you can hit the
agent **repeatedly against the same warm container** instead of paying the
cold-start each time.

**HTTP contract.** The serve proxies `POST /invocations` and `GET /ping` to the
warm container, streaming the request body up and the response — JSON or an SSE
`text/event-stream` — back. A session-id header is injected (a fresh UUID per
request, unless `--session-id` pins one).

**Inbound auth is per-request** (unlike single-shot `invoke-agentcore`, which
validates a `--bearer-token` once at boot). When the runtime declares a
`customJwtAuthorizer`, each `POST` contract request's `Authorization` is
verified against the runtime's OIDC discovery URL / JWKS — exactly as the cloud
does on every `InvokeAgentRuntime`: **401** when no token is present, **403**
when the token is invalid (bad signature / issuer / expiry / audience / scope),
forwarded on pass. `GET /ping` is an unauthenticated health check. A
`--bearer-token` is the default injected when an inbound request carries none;
`--no-verify-auth` disables the gate. A runtime with **no**
`customJwtAuthorizer` authenticates inbound requests with IAM in the cloud
(SigV4 is the default inbound auth, per the
[AgentCore inbound-auth guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)),
so the serve puts a SigV4 gate on its port: every request, `GET /ping` and the
`/ws` upgrade included, reaches the agent only when it is signed for service
`bedrock-agentcore` (and for the stack's literal region or `--region`, when one
is known) with the AWS credentials cdk-local resolves; anything else answers
`403` `{"Message":"Forbidden"}`. IAM policies are not evaluated, a presigned
(query-string) SigV4 URL is not accepted, and a browser `WebSocket` cannot sign,
so pass `--no-verify-auth` to serve such a runtime to unsigned clients.
`cdkl studio` needs neither: the serve announces its gate
(`Inbound SigV4 gate: service bedrock-agentcore, region <region>`), and studio's
own loopback proxy signs the console's HTTP requests and `/ws` upgrade with the
local credentials, server-side only; the browser never holds them. Studio
refuses to sign (and warns) when it or that proxy binds a non-loopback host,
and the proxy signs only a request whose `Host` is loopback (a DNS-rebound page
is refused). Any local process that reaches the proxy port is still served as
your local identity, as `--no-verify-auth` would serve it. `--sigv4` (a runtime with **no**
`customJwtAuthorizer`) signs each forwarded request with AWS SigV4 (service
`bedrock-agentcore`) so the container sees the same `Authorization` / `X-Amz-*`
header set the cloud receives — mutually exclusive with `--bearer-token`.
An intrinsic `DiscoveryUrl` / `AllowedClients` resolves from `--from-cfn-stack`
state exactly as for `invoke-agentcore`; one that cannot resolve serves the
runtime unverified, with a startup warning naming it.

**`/ws` bridge (same port).** The serve also fronts the agent's bidirectional
`/ws` WebSocket endpoint behind a host **bridge** on the same port. The
AgentCore `/ws` upgrade requires the
`X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header (and `Authorization`
under a `customJwtAuthorizer`); a browser `WebSocket` cannot set custom request
headers, so the bridge accepts a header-less client and opens a connection to
the container `/ws` with those headers injected — a fresh session-id UUID per
inbound connection (so each browser tab is its own AgentCore session), unless
`--session-id` pins one.

For HTTP / AGUI it prints `Server listening on ws://127.0.0.1:<port>/ws` and
`HTTP contract served on http://127.0.0.1:<port>` ready lines and runs until
`^C`.

**Protocols.** All four are served. HTTP and AGUI runtimes get
`POST /invocations` + `GET /ping` plus the `/ws` bridge above. **MCP** runtimes
serve `POST /mcp` and **A2A** runtimes serve `POST /` — both pure
request/response pass-through (the client drives the JSON-RPC; the serve does
not interpret the protocol) with **no** `/ws`, so they print a
`Server listening on http://127.0.0.1:<port>` line plus a
`<PROTOCOL> contract served on http://127.0.0.1:<port><path>` line. MCP / A2A
have no `GET /ping`, so the warm-serve readiness gate is an HTTP-response probe
to the protocol path instead.

```bash
# Pick an AgentCore Runtime interactively (TTY), serve it on a free port
cdkl start-agentcore

# Serve a named HTTP runtime on a fixed port, then hit it repeatedly:
cdkl start-agentcore MyStack/Agent --port 8080
curl -X POST http://127.0.0.1:8080/invocations -d '{"prompt":"hello"}'
curl -X POST http://127.0.0.1:8080/invocations -d '{"prompt":"again"}'   # same warm container

# Serve an MCP runtime warm and drive its JSON-RPC contract repeatedly:
cdkl start-agentcore MyStack/McpAgent --port 8000
curl -X POST http://127.0.0.1:8000/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Serve an A2A runtime warm (POST / on the root):
cdkl start-agentcore MyStack/A2aAgent --port 9000
curl -X POST http://127.0.0.1:9000/ -d '{"jsonrpc":"2.0","id":1,"method":"agent/getCard"}'

# A JWT-protected runtime: each request's Authorization is verified per request
# (401 missing / 403 invalid). --bearer-token is the default when none is sent.
cdkl start-agentcore MyStack/Agent --bearer-token "$JWT"
curl -X POST http://127.0.0.1:8080/invocations -H "authorization: Bearer $CALLER_JWT" -d '{}'

# A runtime with no customJwtAuthorizer: sign each forwarded request with SigV4
cdkl start-agentcore MyStack/Agent --sigv4

# Bind to a deployed stack so intrinsic env values / ECR image URIs resolve
cdkl start-agentcore MyStack/Agent --from-cfn-stack
```

| Option | Default | Description |
| --- | --- | --- |
| `--port <n>` | `0` | Serve bind port the client connects to — HTTP `/invocations` / `/ping` + `/ws`, same port (0 = OS-assigned). |
| `--host <ip>` | `127.0.0.1` | Serve bind host. |
| `--session-id <id>` | random UUID per request / connection | Pin one AgentCore session-id header value for every forwarded request + `/ws` connection. |
| `--bearer-token <jwt>` | — | Default Bearer JWT injected when an inbound `POST` carries no `Authorization` (a `customJwtAuthorizer` runtime); also injected on the container `/ws` upgrade. Each request's effective token is verified per request against the runtime's OIDC discovery URL. Mutually exclusive with `--sigv4`. |
| `--no-verify-auth` | (verify on) | Skip inbound verification (local-dev escape hatch): the per-request JWT check of a runtime with a `customJwtAuthorizer`, or the SigV4 gate of one without; a `--bearer-token`, if given, is still forwarded. |
| `--sigv4` | off | Sign each forwarded `POST` with AWS SigV4 (service `bedrock-agentcore`) when the runtime declares **no** `customJwtAuthorizer`, so the container sees the cloud's `Authorization` / `X-Amz-*` headers. Mutually exclusive with `--bearer-token`; ignored (with a warning) on a JWT-protected runtime. |
| `--env-vars <file>` | — | SAM-shape JSON env-var overrides for the agent container. |
| `--platform <platform>` | from `CpuConfigurations` | `docker --platform` for the agent container (build and run). When omitted it follows the runtime's `CpuConfigurations[0].Architecture` exactly as `invoke-agentcore --platform` does (`X86_64` -> `linux/amd64`; `ARM64`, absent or not a literal -> `linux/arm64`, the last with a warning), re-resolved on every `--watch` reload (a soft reload whose platform changed becomes a rebuild). |
| `--no-pull` / `--no-build` | (on) | Skip the image pull / local build. |
| `--container-host <ip>` | `127.0.0.1` | Host IP used to bind the agent container port. A non-loopback value is refused while an inbound check (JWT or SigV4) is active, since that port answers without it; pass `--no-verify-auth` to serve there unchecked. |
| `--timeout <ms>` | `120000` | Container-ready probe timeout (`GET /ping` for HTTP / AGUI; an HTTP-response probe to the protocol path for MCP / A2A). |
| `--assume-role [arn]` | — | Assume the runtime's execution role and forward STS credentials to the container. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--watch` | (off) | Re-synth + reload the warm container in place on a CDK source change, keeping the serve up. A per-firing classifier picks rebuild (boot a fresh container on a new port, re-point the serve) vs soft-reload (`docker cp` + `docker restart` the same container) — the same machinery as `start-service` / `invoke-agentcore --ws --watch`. |
| `--ecr-role-arn <arn>` | — | Role to assume before authenticating against ECR. |
| `--from-cfn-stack [name]` | — | Resolve intrinsic env values / ECR image URIs against a deployed stack. |
| `--stack-region <region>` | — | Region of the state record (with `--from-cfn-stack`). |

**`--watch`.** On a CDK source change the serve re-synths and reloads the warm
container **in place** — the host serve stays up, only the container rotates
(like `start-service`, where the front-door stays and the replicas roll). An
interpreted-language source-only edit (no Dockerfile / dependency-manifest /
compiled-source change) `docker cp`s the freshly-synthed source into the running
container and restarts it (soft-reload, port preserved); a Dockerfile /
dependency / ambiguous edit boots a fresh container on a new port and re-points
the serve. `start-agentcore` is also runnable
from `cdkl studio` (the `agentcore-ws` serve kind, listed as "AgentCore
(serve)") with an in-browser HTTP request composer against the warm contract
plus, for HTTP / AGUI runtimes, an interactive WebSocket console.

## `cdkl start-api` (long-running local API server)

`cdkl start-api` stands up a long-running HTTP server that maps
synthesized API Gateway routes (REST v1, HTTP API, WebSocket) and
Lambda Function URLs to local Lambda invocations against the AWS
Lambda Runtime Interface Emulator. Modeled on `sam local start-api`
but reusing cdk-local's synthesis, asset, and route-discovery
plumbing.

```bash
cdkl start-api                              # TTY: multi-select APIs (→ all); non-TTY: serve all
cdkl start-api --port 3000                  # first API → 3000, second API → 3001, ...
cdkl start-api MyAdminApi                   # serve one API (logical id; single-stack apps)
cdkl start-api MyAdminApi MyPublicApi       # serve a SUBSET (each on its own port)
cdkl start-api MyStack/MyAdminApi           # OR: CDK Construct path (prefix-matched)
cdkl start-api --all-stacks                 # multi-stack: serve EVERY stack's API
cdkl start-api --warm                       # pre-start one container per Lambda
```

### One server per API

Every discovered API surface (`AWS::ApiGatewayV2::Api`,
`AWS::ApiGateway::RestApi`, `AWS::Lambda::Url`) gets its own HTTP
server on its own port. cdk-local prints one `Server listening on
http://<host>:<port>  (<API> (<kind>))` line per server at startup,
and one route table per server underneath.

This is a deliberate departure from `sam local start-api`'s
single-server-per-template model: realistic CDK apps usually define
multiple APIs (admin + public, internal + external) with different
authorizer setups, different CORS configs, and overlapping paths.
Lumping them into one server forces an awkward "first-match-wins"
semantic that doesn't mirror AWS Lambda's actual routing.

Port assignment:

| `--port` value | Per-API port allocation |
| --- | --- |
| `0` (default) | Every server auto-allocates its own port. |
| `3000` | First API → `3000`, second API → `3001`, third → `3002`, ... |

Pass one or more positional `<targets...>` to serve exactly that
**subset** — the union of the named APIs, each on its own port. Omit them
to serve every API (bare in a non-TTY) or to open the multi-select picker
(bare in a TTY). The same target syntax `cdkl invoke` /
`cdkl run-task` use applies to each identifier:

1. **Bare logical id** — `MyHttpApi`. **Single-stack apps only** ([a `cdk.Stage` stack counts](#target-resolution)).
2. **Stack-qualified logical id** — `MyStack:MyHttpApi`.
3. **CDK Construct path / display path** — `MyStack/MyHttpApi/Resource`.
4. **CDK Construct path prefix** — `MyStack/MyHttpApi`.

For Function URLs, the path forms reference the **backing Lambda's**
`aws:cdk:path`, not the auto-generated URL resource. A **WebSocket API**
is targetable by the same id forms (the `AWS::ApiGatewayV2::Api`
resource's logical id / stack-qualified id / construct path), so
`cdkl start-api MyStack/MyWsApi` serves exactly that WebSocket API.

The target filter applies to **WebSocket APIs too**: an explicit target
serves only the named APIs (REST / HTTP / Function URL / WebSocket
alike), and bare `start-api` (no target) serves every API including all
WebSocket APIs. (Previously WebSocket APIs were always served as a group
regardless of the target — so targeting an HTTP API also booted unrelated
WebSocket APIs, and a WebSocket-API target errored with "did not match any
discovered API". Both are fixed.)

When several targets are passed and they span **different stacks**, the
single-stack synth optimization is skipped and every stack is
synthesized, then filtered down to the union. A typo'd identifier that
matches no API is warned about and ignored (the matching siblings still
serve), but if NONE of the identifiers match the run errors.

**Deprecated `--api <id>` alias.** Earlier versions used a `--api`
flag for the same purpose. The flag is still accepted (emitting a
deprecation warn on use), accepts the same four forms, and takes a
**single** identifier — for a subset use multiple positional targets. It
will be removed in a future major release; migrate scripts / CI to the
positional form. Passing both positional targets and `--api` at once
produces an error — they're mutually exclusive.

### Options

| Flag | Default | Notes |
| --- | --- | --- |
| `--port <port>` | `0` (auto-allocate) | First API server's port (subsequent APIs get `port+1`, `port+2`, ...). Pass `0` (default) to auto-allocate each. The actual port assignment is printed at startup. |
| `--host <host>` | `127.0.0.1` | Bind address. |
| `--stack <name>` | single-stack auto-detect | Required when the app has multiple stacks AND no other selector identifies the target. In multi-stack apps the synth stack is picked from the first match of: (1) `--stack <name>`, (2) `--from-cfn-stack <explicit-name>`, (3) the positional targets' shared stack — the one whose display path prefixes them (e.g. `MyStack/MyApi` → `MyStack`, `MyStage/Api/MyApi` → the Stage stack `MyStage/Api`; skipped when the targets span different stacks, in which case every stack is synthesized and filtered to the union), (4) `--all-stacks` (serve every stack). |
| `--all-stacks` | off | Serve every stack's API in a multi-stack app (each API on its own port) instead of erroring out for an ambiguous selection. Refused when two served stacks declare the same logical id for a served Lambda or API — always the case for one `cdk.Stage` instantiated twice — since start-api cannot serve both under one id; serve one stack at a time with `--stack`. Mutually exclusive with a positional target subset, `--stack`, and an explicit `--from-cfn-stack <name>` (those name a single stack); the bare `--from-cfn-stack` flag stays compatible — it binds each routed stack to its own CFn stack. No-op in a single-stack app (that one stack is already served). |
| `--warm` | off | Pre-start one container per discovered Lambda at server boot. Trades RAM for first-request latency. |
| `--per-lambda-concurrency <n>` | `2` | Pool size cap per Lambda. Max 4 in v1; above-cap values are clamped with a warn. |
| `--no-pull` | off | Skip `docker pull` (use cached image), including `public.ecr.aws/lambda/provided:al2023`, which the Runtime Interface Emulator mounted into container Lambdas is copied out of. |
| `--no-build` | off | Skip `docker build` on every container Lambda local-asset build path (reuse the previously-built tag from an earlier server boot). Requires the deterministic tag to already be in the local registry; errors clearly when missing. No-op for ZIP Lambdas and the ECR-pull fallback. Same semantics as `cdkl invoke --no-build`. Compatible with `--no-pull`. |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before authenticating against ECR on the container-Lambda ECR-pull fallback. Issues `sts:AssumeRole` via the CLI's resolved credentials (honoring `--profile`) and uses the resulting temp creds for `ecr:GetAuthorizationToken` + `docker pull`. Required for cross-account / centralized registry pulls. Same-account / same-region pulls do not need this flag. Same semantics as `cdkl invoke --ecr-role-arn`. |
| `--container-host <host>` | `127.0.0.1` | IP the host uses to bind/probe the RIE port. Must be a numeric IP — `docker run -p <ip>:<port>:8080` rejects hostnames like `host.docker.internal`. |
| `--debug-port-base <port>` | unset | Allocate a contiguous `--inspect-brk` port range across Lambdas (one per Lambda). A request hangs until you attach a debugger: while this flag is set every function's `Timeout` is lifted to 36000 seconds (as SAM CLI does). |
| `--debug-port <port>` | unset | Alias of `--debug-port-base` for parity with `cdkl invoke --debug-port`. Reserves a contiguous `--inspect-brk` port range starting at `<port>`. `--debug-port-base` is the canonical name and wins when both are passed. |
| `--env-vars <file>` | unset | SAM-shape JSON: `{"LogicalId":{"KEY":"VALUE"}, "Parameters":{...}}`. Same format as `cdkl invoke`. |
| `--assume-role <arn-or-pair>` | unset | Two forms. (1) `--assume-role <arn>` (global default) — STS-AssumeRole this ARN for every routed Lambda. (2) `--assume-role <LogicalId>=<arn>` (repeatable per-Lambda override) — wins over both the global default and `--assume-role-auto` for the named Lambda. Per-Lambda > (`--assume-role-auto` OR global default) > unset (developer creds passed through). |
| `--assume-role-auto` | off | Issue #256 Option 1 — auto-resolve EACH routed Lambda's own `Role` (from the template's literal-ARN `Properties.Role`, or from `--from-cfn-stack` state for intrinsic-valued roles) and STS-AssumeRole that ARN per-Lambda. Slightly slower boot (N STS calls instead of 0) but the right shape when each routed Lambda's deployed role differs. Mutually exclusive with `--assume-role <arn>` (global default) on the global slot; combining them errors at boot. Compatible with `--assume-role <LogicalId>=<arn>` per-Lambda overrides (the map wins for named Lambdas, auto-resolve handles the rest). Misses (no literal ARN in the template AND no state loaded for the routed stack) warn-and-fall-through to dev creds for that one Lambda. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--watch` | off | Hot reload: re-synth + re-discover routes when `cdk.out/` or any routed Lambda's asset directory changes. Synth failures keep the previous version serving (warn-and-continue, never crashes the server). |
| `--stage <name>` | first attached | Select an API Gateway Stage by `StageName`. Drives `event.stageVariables` (REST v1 + HTTP API v2). For HTTP API v2 routes, `requestContext.stage` is always `$default` regardless of this flag (AWS-side limitation); only `event.stageVariables` is affected. For REST v1 the selected StageName is also threaded into `requestContext.stage`. |
| `--api <id>` | unset | **Deprecated** — use the positional `<targets...>` argument instead. Accepts a SINGLE identifier; for a subset pass multiple positional targets. Same accepted forms. Emits a deprecation warn on use. |
| `--layer-role-arn <arn>` | — | Role to `sts:AssumeRole` before calling `lambda:GetLayerVersion` on every literal-ARN entry in `Properties.Layers`. Same semantics as `cdkl invoke --layer-role-arn`. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack via `ListStackResources` and substitute `Ref` / `Fn::ImportValue` in Lambda env vars with the deployed physical IDs / exports. Use for CDK apps deployed via the upstream CDK CLI. **The bare form is the typical shape** — `cdkl start-api MyStack/MyApi --from-cfn-stack` resolves to the routed stack's CDK name (`MyStack` here) per routed stack. Pass an explicit value (`--from-cfn-stack <name>`) only when the deployed CFn stack name differs from the CDK stack name (e.g. CDK's `stackName` prop was overridden). `Fn::GetAtt` is read from the deployed resource through Cloud Control; what that cannot answer in a routed Lambda's OWN env is recovered from the deployed function's resolved `Environment.Variables` via `lambda:GetFunctionConfiguration`. Same semantics as `cdkl invoke --from-cfn-stack`. |
| `--stack-region <region>` | — | Region of the state record to read. Drives the CFn client region for `--from-cfn-stack`. |
| `--mtls-truststore <path>` | unset | PEM-encoded CA bundle for client-certificate verification. When set, the server switches from HTTP to HTTPS and the TLS handshake rejects clients whose certificate doesn't chain to one of these CAs. Must be set together with `--mtls-cert` + `--mtls-key`; partial flag sets are rejected. See [local-emulation.md](./local-emulation.md) for the openssl recipe + event-shape details. |
| `--mtls-cert <path>` | unset | PEM-encoded server certificate for mutual TLS. Self-signed is fine for local dev. Must be set together with `--mtls-truststore` + `--mtls-key`. |
| `--mtls-key <path>` | unset | PEM-encoded server private key matching `--mtls-cert`. Must be set together with `--mtls-truststore` + `--mtls-cert`. |
| `--strict-sigv4` | off | Opt-in: **deny** `AWS_IAM` SigV4 requests that cannot be cryptographically verified (foreign access-key-id — e.g. a federated / Cognito Identity Pool / cross-account signer — OR no local AWS credentials configured) instead of the default warn-and-pass. **Default off**: cdk-local warn-and-passes unverifiable IAM requests with a placeholder principalId (`unverified-foreign-identity` / `unverified-no-creds`) so local dev exercises app logic without reproducing an auth boundary it cannot fully emulate; the deployed API Gateway still does the real verification. Use `--strict-sigv4` when you want local enforcement to mirror a verified-identity assumption. **Function URLs fronted by a CloudFront OAC always warn-and-pass and ignore `--strict-sigv4`** — CloudFront re-signs origin requests in production, so no local client signature can be verified; see [local-emulation.md](./local-emulation.md#oac-fronted-function-urls-auto-relaxed). |

Plus the [common flags](#common-flags): `-a/--app`, `--output`,
`-c/--context`, `--profile`, `--role-arn`, `--verbose`, `-y/--yes`.

**Container `AWS_REGION`**: a Lambda container gets `AWS_REGION` and
`AWS_DEFAULT_REGION` from the first of `--region`, the shell's `AWS_REGION`,
`AWS_DEFAULT_REGION`, `--stack-region` or the stack's `env.region` (read from
the cloud assembly manifest), the loaded state record's region, then the
profile's `region` in `~/.aws/config` (`--profile`, else `AWS_PROFILE` /
`default`). Both credential paths use it, and `--assume-role`'s STS call
uses the same region. The same order applies to `invoke`, `invoke-agentcore`
/ `start-agentcore`, and every server that boots a Lambda container
(`start-cloudfront`, `start-alb`, `start-microvm`, `start-web-function`), as
it does to ECS task containers. With no region anywhere, the container gets
none, and the handler's SDK reports "Region is missing".

### `cdkl start-api` exit codes

- `1` — startup failure (Docker missing, port bind failed, route
  discovery rejected) OR uncaught exception during the run.
- `130` — stopped by SIGINT (`^C`).
- `143` — stopped by SIGTERM. Both are the shell convention (128 + the signal
  number) and follow the same graceful shutdown; a clean stop is not `0`.
  The shutdown is armed before synth, so a signal during start-up (a
  `--warm` pre-warm included) removes the containers already started, and a
  `docker run` still in flight is waited for and removed.

Detailed coverage of route discovery, REST v1 non-AWS_PROXY
integrations, CORS preflight, stage variables, container lifecycle,
authorizers (Lambda TOKEN/REQUEST, Cognito User Pool, JWT, AWS_IAM
signature verification), VPC-config Lambdas, mTLS, and hot-reload
internals lives in [local-emulation.md](./local-emulation.md).

## `cdkl run-task` (run an ECS task definition locally)

`cdkl run-task <target>` is the ECS counterpart of `cdkl invoke`. It
takes an `AWS::ECS::TaskDefinition` defined in a CDK app and starts
every container on the developer's Docker host — no AWS deploy needed.
The implementation runs one task synchronously, streams every
container's stdout/stderr with a `[<name>]` prefix, and propagates the
essential container's exit code.

The first run pulls the AWS-published
`amazon/amazon-ecs-local-container-endpoints` sidecar (a small
Go binary maintained by awslabs) plus each container's image. The sidecar tag
is `latest-arm64` when the Docker engine is arm64 (such as on Apple silicon)
and `latest-amd64` otherwise; `--platform` does not change it. Docker pulls
the tag even with `--no-pull` if it is not cached.

### Target resolution

Same target-syntax rules as `cdkl invoke`:

- CDK display path (`MyStack/MyService/TaskDef`) — preferred
- Stack-qualified logical id (`MyStack:MyServiceTaskDefXYZ1234`)
- Single-stack apps may omit the stack prefix (`MyTaskDef`; [a `cdk.Stage` stack counts](#target-resolution))

Path matching is prefix-based: an L2 path like
`MyStack/MyService/TaskDef` resolves to the synthesized L1 child
(`MyStack/MyService/TaskDef/Resource`).

### Options

| Flag | Default | Behavior |
| --- | --- | --- |
| `--cluster <name>` | `cdkl` | Surfaced as `ECS_CONTAINER_METADATA_URI_V4`'s `Cluster` field and used as the docker network prefix (`<name>-task-<rand>`). |
| `--env-vars <file>` | unset | SAM-shape JSON overlay. Top-level keys are container names (`ContainerDefinitions[].Name`); `Parameters` is a global overlay. Overrides ECS `Secrets[]`-sourced values too: a secret whose key the file gives for that container (or under `Parameters`) is not fetched at all, so it needs no AWS access, and its value still stays off the `docker run` argv (issue #848). When pointing a container at a tunneled VPC resource (e.g. an Aurora cluster reached via a local port forward), use `host.docker.internal` instead of `127.0.0.1` — `127.0.0.1` inside the container is the container itself, not the host. Same shape as `cdkl invoke --env-vars`. |
| `--container-host <ip>` | `127.0.0.1` | Bind IP for `PortMappings` published ports. Must be a numeric IP — Docker rejects hostnames in `-p <ip>:<port>:<port>`. |
| `--host-port <containerPort=hostPort>` | — | Publish a container port on a specific host port (e.g. `80=8080`); repeatable. Default: host port == container port. Map a privileged container port (< 1024) to a non-privileged host port to avoid macOS Docker Desktop's admin-password prompt. |
| `--assume-task-role [<arn>]` | unset | **Deprecated alias of `--assume-role`** (both forms accepted; `--assume-role` wins when both are passed and emits a one-time deprecation warn when only the legacy form is set). Bare flag uses the task definition's `TaskRoleArn`. Resolves a flat-string ARN directly; for `{Ref: <Role>}` / `{Fn::GetAtt: [<Role>, 'Arn']}` against a same-stack `AWS::IAM::Role`, the deployed role read from the state source (`--from-cfn-stack` or a host-provided extension: the role's recorded ARN, or its name plus the template's literal `Path`); without a state source, cdk-local substitutes the partition and account of the identity the CLI resolved (via STS `GetCallerIdentity`: the `--profile` account when one is selected, otherwise the `--role-arn` role's account when one is given) into `arn:<partition>:iam::<account>:role/<RoleLogicalId>` and warns, since a role CDK names for you is deployed as `<Stack>-<LogicalId>-<suffix>`. Pass an explicit ARN to override. Either way, `sts:AssumeRole` runs once at startup; the resulting creds (valid for one hour) are served by the local metadata sidecar at `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds`. |
| `--assume-role [<arn>]` | unset | Cross-command alias for `--assume-task-role` matching the same flag on `invoke` / `invoke-agentcore` / `start-api`. Same three-form grammar and the same `sts:AssumeRole`-via-metadata-sidecar semantic. Issue #249 / C6 — non-breaking superset of the legacy name. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` / `--assume-task-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack via `ListStackResources` and substitute `Ref` / `Fn::ImportValue` in container env vars / secrets / image URIs / `Command` / `EntryPoint` / `HealthCheck.Command` elements with the deployed physical IDs / exports. Use for CDK apps deployed via the upstream CDK CLI. Bare form uses the CDK stack name; pass an explicit value when the CFn stack name differs. `Fn::GetAtt` is read from the deployed resource through Cloud Control (a resource it cannot read is warn-and-dropped with the cause). See [Env / Secrets substitution](#env--secrets-substitution---from-cfn-stack) below. |
| `--stack-region <region>` | — | Region of the state record to read. Drives the CFn client region for `--from-cfn-stack`. |
| `--no-pull` | off | Skip `docker pull` for every container image and the metadata sidecar. |
| `--no-build` | off | Skip `docker build` on every CDK-asset container (use the previously-built deterministic tag). Requires the tag to already be in the local registry; errors with an actionable message when missing. No-op for ECR-pull / public-registry containers. Same semantics as `cdkl invoke --no-build`. Compatible with `--no-pull`. |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before authenticating against ECR for cross-account / centralized registry pulls. Issues `sts:AssumeRole` via the CLI's resolved credentials (honoring `--profile`) and uses the resulting temp creds for `ecr:GetAuthorizationToken` + `docker pull` on every container whose `Image` resolves to an `<acct>.dkr.ecr.<region>.amazonaws.com/...` URI. Required when the caller does not have direct cross-account access. Same-account / same-region pulls do not need this flag. No-op when `--no-pull` is set. |
| `--platform <platform>` | inferred from `RuntimePlatform.CpuArchitecture` | `linux/amd64` or `linux/arm64`. Resolved once (`--platform`, else `RuntimePlatform.CpuArchitecture`, else unset) and used for every container's `docker run --platform` AND its image step: the CDK-asset build, the public / ECR pull and an `--image-override` build. When unset, `docker run` takes the host's architecture and a CDK-asset build takes the asset's own `platform` (else the host's). The CDK-asset tag `cdkl-run-task-<hash>-<arch>` carries the build architecture, so `--no-build` never reuses an image built for another one. After upgrading, the first `--no-build` for a task with `RuntimePlatform` misses the old suffix-less tag: drop `--no-build` once. `cdkl-override-*` tags are keyed by the platform too; override images are always rebuilt. A soft `--watch` reload whose platform changed rolls a rebuild instead. |
| `--keep-running` | off | Don't `docker rm -f` user containers on task exit (network + sidecar are still torn down). Use when you want to `docker exec` into a stopped container for post-mortems. |
| `--detach` | off | Start the containers and return without streaming logs or auto-tearing them down. Useful in CI smoke tests; caller manages container lifecycle. |
| `--image-override <target=dockerfile or dockerfile>` | — | Rebuild the task definition's pinned (deployed-registry) container image from a local `docker build` of the supplied Dockerfile, then run that locally-built image instead of pulling the pinned one. A task definition has ONE override target (its representative essential container), so an explicit `<target>=<dockerfile>` maps to it — `<target>` may also be the task definition's construct id, logical id or `Stack:LogicalId` (a bare `<dockerfile>` works too — but the bare picker form needs a TTY and is skipped under `--no-interactive-overrides` / non-interactive runs, so prefer the explicit form when scripting). Lets `--from-cfn-stack` still reach real AWS state for env / secrets while you iterate on the application container locally. A pinned-but-uncovered image WARNs that local source edits will not take effect. Same engine as `start-service` / `start-alb`. |
| `--image-build-arg <KEY=VAL>` | — | `docker build --build-arg KEY=VAL` applied to the `--image-override` build (repeatable). |
| `--image-build-secret <id=src>` | — | `docker build --secret id=<id>,src=<src>` applied to the `--image-override` build (repeatable); enables `RUN --mount=type=secret,id=<id>` in the Dockerfile. |
| `--image-target <stage>` | — | `docker build --target <stage>` for the `--image-override` build (stop at an intermediate multi-stage stage). |
| `--image-context <dir>` | Dockerfile's directory | `docker build` context for the `--image-override` build, for a Dockerfile below it (a monorepo: `--image-override <target>=apps/api/Dockerfile --image-context .`). Also `<target>=<dir>`. Resolved against cwd; must be an existing directory. |
| `--no-interactive-overrides` | off | Suppress the interactive boot prompt that asks for a Dockerfile when the image is pinned (use in CI / scripted runs). |
| `--strict-overrides` | off | Fail fast when the pinned image stays uncovered after `--image-override` resolves. |

Plus the [common flags](#common-flags): `-a/--app`, `--output`,
`-c/--context`, `--profile`, `--role-arn`, `--verbose`, `-y/--yes`.

### Networking model

For every task invocation cdk-local:

1. Creates a fresh docker network `cdkl-task-<random>` (or
   `<--cluster>-task-<random>`) with subnet `169.254.170.0/24` with a task role,
   else `169.254.171.0/24` or the next free `169.254.<N>.0/24` (see below).
2. Starts the AWS-published
   `amazon/amazon-ecs-local-container-endpoints` sidecar
   on the network at `.2` of that subnet (the well-known `169.254.170.2`
   with a task role).
3. Starts every user container on the same network with
   `--network-alias <container-name>` so siblings resolve each other by
   their CFn `ContainerDefinitions[].Name`.
4. Injects per-container env vars:
   `ECS_CONTAINER_METADATA_URI_V4=http://<sidecar-ip>/v4/<container-name>`
   and (when `--assume-role` / `--assume-task-role` is set)
   `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds`. The sidecar holds the
   assumed role's credentials and serves them at `/creds`, so an AWS SDK in
   the container runs as the task role. Without a task role,
   `--profile` credentials are mounted read-only as a shared credentials
   file (`AWS_SHARED_CREDENTIALS_FILE` + `AWS_PROFILE`), and with no
   credential flag the default chain is set as `AWS_*` env. Neither happens
   under `--aws-emulator`.
5. Sets each container's `AWS_REGION` from the first of `--region`, the
   host's `AWS_REGION`, `AWS_DEFAULT_REGION`, `--stack-region` or the stack's
   `env.region`, the loaded state record's region, then the profile's
   `region` in `~/.aws/config` (`--profile`, else `AWS_PROFILE` / `default`),
   as a deployed task always has its region in the environment. The same
   applies to `start-service` and `start-alb`, which run their tasks through
   this engine. A container's own `Environment` or `--env-vars` entry still
   wins, and with no region anywhere `AWS_REGION` stays unset.

AWS SDKs read `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` only from the fixed
address `169.254.170.2`, so a run with a task role always uses
`169.254.170.0/24`, and only one run with a task role (`run-task`, or
`start-service` / `start-alb` with `--assume-role`) can be active per host; a
second one fails with an error naming the docker network that holds the
subnet. A `run-task` without a task role never takes `169.254.170.0/24`: it
uses `169.254.171.0/24`, or the next free `169.254.<N>.0/24` when another run
holds that, so several can run side by side.

`awsvpc` network mode is mapped to `bridge` locally with a warn line —
docker cannot emulate ENI-per-task, so the task gets no VPC subnet or
security group, and its traffic leaves through the host network.

### ECR image resolution

`ContainerDefinitions[].Image` is parsed in three tiers:

1. **Public images** — `public.ecr.aws/...`, `docker.io/...`,
   `nginx:latest`, etc. → plain `docker pull` (subject to `--no-pull`).
2. **Direct ECR URIs** —
   `<account>.dkr.ecr.<region>.amazonaws.com/<repo>:<tag>` (flat
   string, no intrinsics), in any partition — or, in the commercial and
   GovCloud partitions only, the same repository through the FIPS
   (`dkr.ecr-fips`), dual-stack (`dkr-ecr.<region>.on.aws`) or dual-stack
   FIPS (`dkr-ecr-fips.<region>.on.aws`) host → `pullEcrImage` (STS check + ECR auth against the host
   being pulled + `docker pull`). Cross-account / cross-region supported: cdk-local
   builds the ECR client for the URI's region and (when `--ecr-role-arn
   <arn>` is passed) issues `sts:AssumeRole` to gain credentials in
   the target account.
3. **CDK-asset images** (`ContainerImage.fromAsset` /
   `DockerImageAsset`) → `cdk.out/<stack>.assets.json` lookup →
   `docker build` via the shared docker-build helper, tagged
   `cdkl-run-task-<asset-hash>`.

For `Fn::Sub` / `Fn::GetAtt` shapes pointing at AWS pseudo parameters
or a same-stack ECR repository (the typical
`ContainerImage.fromEcrRepository(repo)` synthesis), two additional
resolution tiers fire **before** the URI is fed to tier 2:

- **AWS pseudo-parameter substitution (no state needed)**:
  `${AWS::AccountId}` → STS `GetCallerIdentity` (lazy, cached for the
  run); `${AWS::Region}` → `AWS_REGION` / `AWS_DEFAULT_REGION` /
  synth-derived stack region; `${AWS::Partition}` → derived from
  region; `${AWS::URLSuffix}` → matches partition.
- **Same-stack ECR Repository reference (state needed)**: when the
  `Fn::Sub` body contains `${<LogicalId>}` against an
  `AWS::ECR::Repository`, or when the template uses `Fn::GetAtt:
  [<Repo>, 'RepositoryUri']`, cdk-local needs the deployed physical
  repo name. Pass `--from-cfn-stack` (the stack must have been deployed
  via `cdk deploy`); cdk-local loads state, substitutes the physical
  name, then routes through tier 2. Without state, or when the deployed
  stack has no such repository, the image is a pinned target
  `--image-override` (with `--image-context` for a monorepo Dockerfile)
  can replace with a local build (issue #847); left uncovered, the run
  stops before any container starts, with an error naming the missing
  state source or, for a deployed stack without the repository, the
  missing record. Any other image cdk-local cannot resolve is handled the
  same way.

### Env / Secrets substitution (`--from-cfn-stack`)

`ContainerDefinitions[].Environment[].Value` and `Secrets[].ValueFrom`
entries are commonly intrinsic-valued in real-world CDK ECS apps —
`table.tableName` synthesizes as `Ref`, `table.tableArn` as
`Fn::GetAtt`, `ecs.Secret.fromSecretsManager(secret)` as `Ref` against
the secret (returns the deployed ARN), etc. Without a state source
these intrinsics are silently dropped and the developer sees an empty
env var or a missing secret.

`cdkl run-task --from-cfn-stack` substitutes every intrinsic-valued
entry against the deployed CFn stack plus AWS pseudo parameters:

| Intrinsic | Source |
| --- | --- |
| `Ref: <LogicalId>` | `ListStackResources` physical resource id |
| `Fn::ImportValue: <ExportName>` | `ListExports` (paginated, memoized) |
| `Fn::Sub: '...${X}...${AWS::Region}...'` | recursive substitution against CFn lookups + pseudo parameters |
| `Fn::Join: [<delim>, [<elements>]]` | recursive substitution of every element, then `Array.join` |
| `Ref: AWS::AccountId` / `AWS::Region` / `AWS::Partition` / `AWS::URLSuffix` | STS `GetCallerIdentity` (lazy, cached) + the resolved region + region-derived partition / URL suffix |
| `Ref: AWS::StackName` | the deployed stack name: the explicit `--from-cfn-stack <name>`, else the stack's synthesized name. `AWS::StackId` is not resolved (dropped with a warning) |
| `Fn::GetAtt: [<LogicalId>, <Attr>]` | read from the deployed resource through Cloud Control `GetResource` (see [`Fn::GetAtt` recovery](#cloudformation-driven-env-recovery---from-cfn-stack)); a resource it cannot read is warn-and-dropped with the cause. A credential attribute reaches the container off the `docker run` argv, and is refused in `Command` / `EntryPoint` / `HealthCheck.Command` |

Per-key best-effort: when a substitution can't be produced (state
missing for a referenced logical ID, attribute not captured, unsupported
intrinsic), the env / secret entry is dropped and a per-key warning
surfaces on the task's warnings line — a dropped env / secret entry never
aborts the run-task invocation (a container command element is the
exception, below). State-load failures (no record, ambiguity, region resolution
error) also degrade to warn-and-fall-back rather than hard-fail.

A cross-stack `Fn::ImportValue` / `Fn::GetStackOutput` resolves at any
depth, including nested inside `Fn::Join` / `Fn::Sub` — the shape CDK
synthesizes for a cross-stack token embedded in a longer string
(`` `s3://${otherStack.bucket.bucketName}` ``).

Container `Command` / `EntryPoint` / `HealthCheck.Command` elements
(`command: ['--bucket', bucket.bucketName]`) resolve the same way, in
place. They are NOT best-effort: an element that cannot be resolved (no
state source, a missing record, a cross-stack producer that is not
deployed) stops `run-task` / `start-service` / `start-alb` before any
container starts, naming the container, the field and the element's
index, because running without it runs a different command than the
deployed task. An element that reads a secret (a `Fn::GetAtt` on a
credential-bearing attribute such as `AWS::IAM::AccessKey.SecretAccessKey`
or `AWS::AppSync::ApiKey.ApiKey`, any custom-resource attribute, a nested
stack's `Outputs.*`, an attribute state records masked, a cross-stack
value recorded masked even when joined into a longer string, a
`Fn::GetAtt` target or `Fn::Sub` template built from a cross-stack
reference (a shape CloudFormation does not accept), a
`SecureString` parameter, or a value that resolves to a `{{resolve:...}}`
reference) is refused too, since it would land on the `docker run`
command line: pass it through `Environment` or `Secrets` instead.

A value another stack exports (`Fn::ImportValue`) is checked for the
producer stack's secrets, read from CloudFormation (`ListStackResources`,
`DescribeStacks`, `GetTemplate` on the exporting stack): one holding a
secret, or one that cannot be checked, is refused in an argv element,
passed value-less in `Environment` (and in a Lambda or AgentCore env var)
and dropped as a `Secrets` `ValueFrom`.
What it covers and what it does not:
[local-emulation.md](local-emulation.md#env--secrets-substitution---from-cfn-stack).

Resolved `Secrets[].ValueFrom` strings then flow into the standard
SecretsManager / SSM resolver below.

### Secrets / SSM parameter resolution

`ContainerDefinitions[].Secrets[].ValueFrom` entries are resolved once
at startup via the AWS SDK (after any `--from-cfn-stack` intrinsic
substitution above). Three accepted shapes:

| `valueFrom` | API |
| --- | --- |
| `arn:aws:secretsmanager:<region>:<account>:secret:<name>` | `SecretsManagerClient.GetSecretValue` |
| `arn:aws:secretsmanager:<region>:<account>:secret:<name>:<json-key>::` | `GetSecretValue`, then JSON.parse + extract `json-key` |
| `arn:aws:ssm:<region>:<account>:parameter/<name>` | `SSMClient.GetParameter({ WithDecryption: true })` |

Resolution failures (NotFound / AccessDenied / network error / invalid
ARN) hard-fail with the offending container + secret name. Explicit
failure beats silently-empty.

### Container start ordering — `DependsOn`

| Condition | What cdk-local waits for |
| --- | --- |
| `START` | Dependency's `docker run` has returned. |
| `COMPLETE` | Dependency's container has exited (any code). |
| `SUCCESS` | Dependency's container has exited with exit code 0. |
| `HEALTHY` | Dependency's `HEALTHCHECK` reports `healthy` (polled every 1s, capped at 5 min). |

Cyclic dependencies → hard-error at discovery with the offending cycle
named. Topological sort decides the start order; siblings with no
dependsOn relation start in template order.

### Volumes

| `Volumes[]` shape | Local realization |
| --- | --- |
| `Host: { SourcePath: '/some/path' }` | `docker run -v /some/path:<containerPath>` bind mount (caller's responsibility that the host path exists; a missing path emits a warn) |
| `Host` (no `SourcePath`) | Docker anonymous volume — empty per-task scratch |
| `DockerVolumeConfiguration: { Scope: 'task' \| 'shared', Driver, DriverOpts }` | `docker volume create --driver <driver> --opt ...` per task; per-task scope is torn down at exit |
| `EFSVolumeConfiguration` | **Hard-error**. Bind-mount a local directory at the same `containerPath` instead. |
| `FSxWindowsFileServerVolumeConfiguration` | **Hard-error**. |

### Lifecycle + teardown

1. The first `essential: true` container (defaults to `containers[0]`
   when no container declares `essential: false`) drives the task.
2. When the essential container exits, cdk-local `docker stop`s every
   other container with a 10s grace then `docker rm -f`.
3. The metadata sidecar is `docker rm -f`'d and the docker network is
   removed.
4. cdk-local exits with the essential container's exit code.

`^C` triggers the same teardown. A second `^C` lets it finish; a third
exits immediately (130 for SIGINT, 143 for SIGTERM), skipping container cleanup (same pattern as
`cdkl start-api`).

`--detach` skips steps 1, 2, and 4. The sidecar and user containers
stay running for the caller to manage. cdk-local prints the network
name on exit so you can `docker ps --filter network=<name>` to inspect.
The files the containers mount from temp directories (`--profile`
credentials, the `--aws-emulator` / `--ca-bundle` CA bundle, the Java
trust store, the sidecar config) stay too: cdk-local prints each
directory, to remove after the containers.

`--keep-running` skips step 2 only, and keeps the loopback forwarder
each kept container runs in (under a loopback AWS endpoint). The
network + sidecar are still torn down. Use to `docker exec` into a stopped container post-mortem.

### `cdkl run-task` exit codes

- `0` — essential container exited 0.
- N (non-zero) — essential container exited N (cdk-local propagates
  the code).
- `130` / `143` — stopped by SIGINT (`^C`) / SIGTERM, after the teardown
  (the shell convention: 128 + the signal number).
- Various cdk-local-side error codes (Docker missing, target not
  found, network creation failed, secret resolution failed, ...)
  follow the global handler's defaults (typically 1).

## `cdkl start-service` (run an ECS Service locally)

`cdkl start-service <targets...>` is the long-running counterpart of
`cdkl run-task`. It locates one or more `AWS::ECS::Service` resources
in the synthesized template, chains into the existing `run-task`
machinery once per `DesiredCount` replica (clamped by `--max-tasks`,
default 3), and keeps every replica running until `^C`. Failed
replicas restart per `--restart-policy` with exponential backoff (1s →
30s capped) so a crash-looping container does not hammer docker.

Every replica booted in one CLI invocation joins ONE shared docker
network (`<cluster>-svc-<rand>`, subnet `169.254.171.0/24`, with the
metadata-endpoint sidecar at `169.254.171.2`) so peer services reach
each other by container IP / network alias without `docker network
connect` choreography. When another `start-service` / `start-alb` process
already holds that /24, the run takes the next free link-local /24
instead, and the sidecar address and every container's
`ECS_CONTAINER_METADATA_URI_V4` follow it — so several processes can run
side by side. (`cdkl run-task` differs — it uses a per-task network of its
own.)

With `--assume-role` / `--assume-task-role`, the shared network uses
`169.254.170.0/24` instead, with the sidecar at `169.254.170.2`, the only
address AWS SDKs read task-role credentials from. The sidecar serves the
assumed role's credentials at `/creds` (every container gets
`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds`). Without a task role,
`--profile` credentials are mounted as a shared credentials file, and with no
credential flag every container gets the host default chain as `AWS_*` env,
resolved at startup and at each `--watch` rebuild or rolling restart (a
crash restart or soft-reload keeps the keys the replica started with; not
under `--aws-emulator`). One sidecar holds one set of
credentials, so every service in the run must resolve to the SAME task role —
when the bare flag resolves different roles for different services, the run
fails and names both; pass one with `--assume-role <arn>`. Only one run with a
task role can be active per host, and a second fails naming the docker network
that holds the subnet. The role is assumed once at startup, so its credentials
expire after one hour; restart the run to refresh them.

When two or more `<targets>` are supplied, every service is booted into
a shared Cloud Map / Service Connect registry on that one network so peer
services discover each other via a `docker --add-host` DNS overlay.

> **Host-port publishing and multi-replica services.** A
> **single-replica** service publishes its container `PortMappings` to
> the host (`-p <container-host>:<hostPort>:<containerPort>`) so you can
> `curl localhost:<port>` from the host. A **multi-replica** service
> (effective replica count > 1 after the `--max-tasks` clamp) does NOT
> publish host ports: N replicas all map the same container port, so a
> fixed host-port publish would make the 2nd+ replica fail to boot with
> `Bind for 127.0.0.1:<port> failed: port is already allocated`. This
> matches production. Peers still reach a multi-replica service by
> container IP / network alias on the shared docker network; to hit a
> specific replica from the host, `docker exec` into it or read its IP
> from `docker inspect`. To reach an **ALB-fronted** service the way
> external traffic does — a single stable host endpoint that round-robins
> across the replicas — run [`cdkl start-alb`](#cdkl-start-alb-run-an-alb-fronted-service-locally)
> (name the ALB) instead; `start-service` itself is a pure replica runner
> and opens no front-door.
>
> **macOS privileged ports.** The host port equals the container port by
> default. On macOS, Docker Desktop binds host ports below 1024 through a
> privileged helper (`com.docker.vmnetd`) that prompts for an admin
> password. To avoid the prompt, map the privileged container port to a
> non-privileged host port explicitly with `--host-port` (repeatable),
> e.g. `--host-port 80=8080` — then reach the container at
> `127.0.0.1:8080`. cdk-local never changes the host port silently.

### Target resolution

Same grammar as `cdkl run-task`:

- `Stack/Service/...` (display path) or `Stack:LogicalId` (logical
  id).
- Single-stack apps may omit the stack prefix ([a `cdk.Stage` stack counts](#target-resolution)).
- The target MUST resolve to an `AWS::ECS::Service`; passing a bare
  TaskDefinition surfaces a clear "use cdkl run-task" hint.

The Service's `TaskDefinition` property MUST be `{Ref:
'<TaskDefLogicalId>'}` referencing a same-stack
`AWS::ECS::TaskDefinition` (the standard CDK shape). Cross-stack
TaskDefinitions and `Fn::ImportValue` shapes are rejected with a clear
error.

### Options

| Flag | Default | Behavior |
| --- | --- | --- |
| `--cluster <name>` | `cdkl` | Cluster name surfaced to `ECS_CONTAINER_METADATA_URI_V4` and used as the docker network prefix. Each replica's network appends `-svc-<service>-r<index>` so per-replica networks are easy to identify in `docker ps`. |
| `--max-tasks <n>` | `3` | Hard cap on local replica count regardless of template `DesiredCount`. Local dev machines should not run an unbounded number of containers. Cannot exceed the per-replica /24 subnet allocator's range. |
| `--restart-policy <policy>` | `on-failure` | Restart-on-exit behavior. `on-failure` restarts only on non-zero exit; `always` restarts on every exit; `none` shuts the affected replica down and runs the service degraded. |
| `--env-vars <file>` | — | SAM-shape JSON env-var overrides; same format as `cdkl run-task`. |
| `--container-host <ip>` | `127.0.0.1` | Host IP to bind published container ports to. Must be a numeric IP. |
| `--host-port <containerPort=hostPort>` | — | Publish a container port on a specific host port (e.g. `80=8080`); repeatable. Default: host port == container port. Map a privileged container port (< 1024) to a non-privileged host port to avoid macOS Docker Desktop's admin-password prompt. Single-replica services only. |
| `--assume-task-role [arn]` | unset | **Deprecated alias of `--assume-role`** (both forms accepted; `--assume-role` wins when both are passed and emits a one-time deprecation warn when only the legacy form is set). Assume the task definition's `TaskRoleArn` (or the supplied ARN) and forward STS-issued temp credentials via the metadata sidecar so every replica's containers run with the deployed task role. Same three-form grammar as `cdkl run-task`. Every service in the run must resolve to the same role, and only one run with a task role can be active per host (see the shared-network note above). |
| `--assume-role [arn]` | unset | Cross-command alias for `--assume-task-role` matching the same flag on `invoke` / `invoke-agentcore` / `start-api`. Same three-form grammar and the same `sts:AssumeRole`-via-metadata-sidecar semantic. Issue #249 / C6 — non-breaking superset of the legacy name. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` / `--assume-task-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before ECR `docker pull` for cross-account / centralized registries. Same shape as `cdkl run-task`. |
| `--platform <platform>` | inferred | Force `--platform linux/amd64` or `linux/arm64`. |
| `--no-pull` | off | Skip `docker pull` for every container image and the metadata sidecar. |
| `--no-build` | off | Skip `docker build` on every CDK-asset container (use the previously-built deterministic tag). Requires the tag to already be in the local registry; errors when missing. No-op for ECR-pull / public-registry containers. Same semantics as `cdkl run-task --no-build`. Compatible with `--no-pull`. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack via `ListStackResources` and substitute `Ref` / `Fn::ImportValue` in container env vars / secrets / image URIs / `Command` / `EntryPoint` / `HealthCheck.Command` elements with the deployed physical IDs / exports. Use for CDK apps deployed via the upstream CDK CLI. Bare form uses the CDK stack name (per target when multiple `<targets...>` are supplied). `Fn::GetAtt` is read from the deployed resource through Cloud Control (a resource it cannot read is warn-and-dropped with the cause). Same shape as `cdkl run-task --from-cfn-stack`, including the producer-secret check on an imported value. |
| `--stack-region <region>` | — | Region of the state record to read. Drives the CFn client region for `--from-cfn-stack`. |
| `--watch` | off | Hot reload: re-synth + per-replica rolling deploy when the CDK app's source changes (mirrors `cdkl start-api --watch` semantics; honors `cdk.json` `watch.include` / `watch.exclude`). Each replica is rolled one at a time — boot a shadow replica with the new image under a bumped generation suffix, wait for a TCP-ready probe on the container port, atomically swap Service-Connect / Cloud Map registrations, then retire the old container — so peer services see zero connection refusals across the reload even on multi-replica services. Synth failures keep the previous replica(s) serving (warn-and-continue). Off by default. |
| `--no-logs` | off | Disable foreground streaming of each replica container stdout/stderr. By default every booted replica streams its docker logs to the host terminal with a `[svc=<service> r=<replica-index> c=<container>]` prefix, matching `cdkl run-task`'s log surface (so application `console.log` calls are visible without a side `docker logs -f`). Pass `--no-logs` for multi-replica / multi-service runs whose interleaved log volume is unreadable; `docker logs -f <id>` in a separate terminal stays available. |

Plus the [common flags](#common-flags): `-a/--app`, `--output`,
`-c/--context`, `--profile`, `--role-arn`, `--verbose`, `-y/--yes`.

### Lifecycle

`^C` (SIGINT) and SIGTERM trigger a graceful shutdown across every
replica in parallel — each replica's docker containers + per-replica
network + metadata sidecar are torn down via the same cleanup path
`cdkl run-task` uses. A second `^C` lets that teardown finish; a third
bypasses it and exits immediately (130 / 143 by the signal) so users have an escape hatch when
docker hangs.

### `awsvpc` network mode

ECS Services on Fargate require `awsvpc`. cdk-local maps `awsvpc` to a
per-task docker bridge network with a startup warn; security groups
are NOT enforced locally and per-task ENIs are not emulated.

### ALB front-door

`start-service` is a pure compute runner and opens no load-balancer
front-door. To reach an ALB-fronted service the way external traffic does,
run [`cdkl start-alb`](#cdkl-start-alb-run-an-alb-fronted-service-locally)
and name the ALB.

### `cdkl start-service` exit codes

- `1` — startup failure (Docker missing, target not an ECS Service,
  network creation failed) OR uncaught exception during the run.
- `130` — stopped by SIGINT (`^C`).
- `143` — stopped by SIGTERM. Both are the shell convention (128 + the signal
  number) and follow the same graceful shutdown; a clean stop is not `0`.
  The shutdown is armed before synth, so a signal during start-up removes
  what was already started (the shared network and its metadata sidecar
  included).

## `cdkl start-alb` (run an ALB-fronted service locally)

`cdkl start-alb <targets...>` is the ALB counterpart of `cdkl start-api`:
you name the **Application Load Balancer**, and cdk-local discovers the
ECS service(s) behind its HTTP and HTTPS listeners, boots their replicas
(the same shared docker network + Cloud Map + restart watcher as
`start-service`), and stands up a host-side **front-door** on each
listener port that round-robins each request across the running replicas
— one stable host endpoint, like behind a real load balancer. The
front-door applies the listener's rules across all six ALB condition
fields — **`path-pattern`**, **`host-header`**, **`http-header`**,
**`http-request-method`**, **`query-string`**, and **`source-ip`** — so
one host port can route across several backing services (e.g. `/api/*`
or `api.example.com` or `X-Tenant: acme` or `POST` writes or `?version=2`
or a `10.0.0.0/8` source range to one service, the default to another)
the way the deployed ALB does — including **weighted** forwards and
**`redirect` / `fixed-response`** actions.

`start-service` vs `start-alb` mirrors `invoke` / `run-task` (the compute
alone) vs `start-api` (the routed entry in front of the compute). Use
`start-service` for an ECS service with no load balancer (workers, queue
consumers, Service-Connect-only services) or to run the containers and
hit them directly; use `start-alb` for an `ApplicationLoadBalancedFargateService`-style
service you want to reach the way external traffic does.

### Resolution model

`start-alb` resolves the ALB you name → its
`AWS::ElasticLoadBalancingV2::Listener`s (matched by `LoadBalancerArn`) →
each listener's default action **and** its
`AWS::ElasticLoadBalancingV2::ListenerRule`s (any of the six ALB condition
fields: `path-pattern`, `host-header`, `http-header`,
`http-request-method`, `query-string`, `source-ip`) → each `forward`
action's `AWS::ElasticLoadBalancingV2::TargetGroup`(s) → either the
`AWS::ECS::Service` whose `LoadBalancers[]` references that target group (a
reverse scan — there is no direct TG → service pointer) or, for a
`TargetType: lambda` group, the backing `AWS::Lambda::Function` it targets.
The front-door for a listener port holds a routing table: each request is
matched against the rules in `Priority` order (lower number first; ALB
`*` / `?` glob for path / host / header / query-string conditions; exact
case-sensitive uppercase match for `http-request-method`; CIDR match for
`source-ip`), falling back to the default action; an unmatched request
with no default action returns 404. A `redirect` / `fixed-response` action
is synthesized directly; a weighted `forward` picks a target group by
weight. Each booted
replica publishes its target container port on an **ephemeral** host port
(so N replicas never collide), and the front-door forwards to those —
cross-platform, since traffic goes through published ports rather than
docker-network IPs the host can't reach on macOS Docker Desktop.

### Target resolution

- `Stack/Alb` (display path) or `Stack:LogicalId`; single-stack apps may
  omit the stack prefix ([a `cdk.Stage` stack counts](#target-resolution)). Omit `<targets>` in a TTY to
  multi-select.
- The target MUST resolve to an application
  `AWS::ElasticLoadBalancingV2::LoadBalancer` (NLBs are skipped).

### Options

Same option set as `cdkl start-service` (`--cluster`, `--max-tasks`,
`--restart-policy`, `--env-vars`, `--container-host`, `--assume-task-role`,
`--ecr-role-arn`, `--platform`, `--no-pull`, `--no-logs`, `--from-cfn-stack`,
`--stack-region`, `--watch`, plus the [common flags](#common-flags)),
except `--host-port` is replaced by the front-door flags below.

| Flag | Default | Behavior |
| --- | --- | --- |
| `--lb-port <listenerPort=hostPort>` | — | Bind the front-door on a specific host port (e.g. `80=8080`); repeatable. Default: host port == ALB listener port. Remap a privileged listener port (< 1024) to a non-privileged host port on macOS. |
| `--assume-host <host>` | — (the request's own Host) | Treat every inbound request as if it carried `Host: <host>`: `host-header` rule conditions see `<host>`, and the target receives it as its `Host` header (ECS replica, Lambda target event, WebSocket upgrade), as behind the deployed ALB on its own domain name — so a browser or a frontend sending `Host: localhost` reaches a rule written for the production name. `<listenerPort>=<host>` (e.g. `443=api.example.com`) applies to one listener and wins over a bare `<host>`; repeatable. The value is a host name or IP literal with an optional `:port` (no wildcard); a second bare value or a second value for one listener port is refused. Other rule conditions are unaffected. A redirect action's `#{host}` keeps the request's own Host, so the browser stays on the local front-door. The listener banner prints the assumed host, and the no-rule-matched 404 body names both. |
| `--tls` | off | Terminate TLS locally for cloud-HTTPS listeners. Default: a cloud-HTTPS listener is served over plain HTTP locally (with `X-Forwarded-Proto: https` preserved so the upstream app still sees the deployed listener protocol). Implied by `--tls-cert` / `--tls-key`. Use this when local-dev cookies need `Secure` / `SameSite=None`, when the upstream app inspects TLS metadata, or for mTLS / SNI testing — otherwise plain HTTP is friendlier (no self-signed cert warnings in `curl` / browser). |
| `--tls-cert <path>` | unset | PEM-encoded server certificate for HTTPS front-door listeners. Implies `--tls`. Must be set together with `--tls-key`. Pass `--tls` alone (without `--tls-cert` / `--tls-key`) to auto-generate a self-signed cert (cached under `$XDG_CACHE_HOME/cdk-local/alb-https/`, defaulting to `~/.cache/cdk-local/alb-https/`); requires `openssl` on PATH. The deployed Listener `Certificates[]` are NOT fetched — ACM private keys are not retrievable by design. |
| `--tls-key <path>` | unset | PEM-encoded server private key matching `--tls-cert`. Implies `--tls`. Must be set together with `--tls-cert`. |
| `--no-verify-auth` | (verify enabled) | Disable local enforcement of `authenticate-cognito` / `authenticate-oidc` actions. Every request is served as if the guard passed. Useful for local dev that does not want to mint a Bearer token. |
| `--bearer-token <jwt>` | unset | Default Bearer JWT this command **injects only when missing** as the receiving local ALB front-door — `cdkl start-alb` accepts outside-in requests, so this token is the fallback slotted into `Authorization: Bearer <jwt>` if the caller did not already supply one. Verified against the same JWKS / OIDC discovery URL the deployed ALB would (signature + `iss` + `aud` + `exp`). Cookie pass-through (`AWSELBAuthSessionCookie-*`) also bypasses the guard. Contrast with `cdkl invoke-agentcore --bearer-token` where the role flips: that command is the outbound caller and always presents this token (the supplier). |
| `--watch` | off | Hot reload: re-synth + per-replica rolling deploy of every ECS service behind the ALB when the CDK app's source changes (mirrors `cdkl start-service --watch` semantics; honors `cdk.json` `watch.include` / `watch.exclude`). Each replica is rolled one at a time — boot a shadow under a bumped generation suffix, wait for a TCP-ready probe on the container port, atomically register it in the front-door pool, then drop the old entry and retire the old container — so a continuous external request stream against the listener port sees zero connection refusals across the reload. The host front-door (TLS materials, JWKS cache, Lambda-target containers, listener sockets) stays up across the reload; only the per-replica pool entries rotate. Lambda target groups behind the ALB are a no-op on reload (the warm RIE container keeps its boot-time image). Synth failures keep the previous replica(s) serving (warn-and-continue). Off by default. |

```bash
# ALB listener on :80 -> remap to a non-privileged host port on macOS
cdkl start-alb MyStack/WebAlb --lb-port 80=8080
# then: curl http://127.0.0.1:8080/  (round-robins across replicas)

# Cloud-HTTPS listener on :443 served over plain HTTP locally (default)
cdkl start-alb MyStack/WebAlb --lb-port 443=8443
# then: curl http://127.0.0.1:8443/
# (the upstream app still sees X-Forwarded-Proto: https)

# Opt in to real TLS termination with an auto-generated self-signed cert
cdkl start-alb MyStack/WebAlb --lb-port 443=8443 --tls
# then: curl --insecure https://127.0.0.1:8443/

# Opt in to real TLS with a BYO cert (must be set together; implies --tls)
cdkl start-alb MyStack/WebAlb --tls-cert ./server.pem --tls-key ./server-key.pem

# Route by a production-only host-header rule from a browser (Host: localhost)
cdkl start-alb MyStack/WebAlb --lb-port 443=8443 --assume-host api.example.com
# then: open http://localhost:8443/  (matched as api.example.com; the app sees that Host)

# Authenticate-cognito: inject a pre-minted JWT as the default Authorization
cdkl start-alb MyStack/WebAlb --bearer-token "$(aws cognito-idp ... | jq -r .AuthenticationResult.IdToken)"
# or skip the auth check entirely for local dev
cdkl start-alb MyStack/WebAlb --no-verify-auth
```

### Scope

**HTTP** and **HTTPS** listeners with **ECS** and **Lambda** targets, with
priority-ordered listener rules matching every ALB condition field —
`path-pattern` and `host-header` (ALB `*` / `?` glob; host case-insensitive,
path-only excludes the query string), `http-header` (case-insensitive name
lookup + case-insensitive value glob), `http-request-method` (exact uppercase
match, no wildcards), `query-string` (`{ Key?, Value }` globs, case-insensitive,
percent / `+` decoded), and `source-ip` (IPv4 / IPv6 CIDR; IPv4-mapped IPv6
source addresses are unmapped before matching). Both default actions and rule
actions support single-target `forward`, **weighted** (multi-target) `forward`
(weighted-random selection; weight 0 never selected; a forward may mix ECS
and Lambda targets), `redirect` (301 / 302 with the
`#{protocol|host|port|path|query}` placeholders resolved against the
request — `#{protocol}` defaults to the listener's own scheme), and
`fixed-response` (synthesized status / content-type / body). A
`TargetType: lambda` target group invokes the backing Lambda locally — the
request becomes the ALB `requestContext.elb` event, runs through the Lambda RIE,
and the response is translated back (a malformed response → 502).

Condition values must be literal strings, with one exception: a `host-header`
value of `Fn::GetAtt [<Alb>, DNSName]` naming the ALB the listener belongs to
(CDK's `ListenerCondition.hostHeaders([alb.loadBalancerDnsName])`) matches
any `Host`, since every request that reaches the local front door is
addressed to it. This is the one difference from AWS: there a request by IP
(`Host` is an IP) misses that rule and gets the default action; locally it
matches. Any other value that cannot be resolved locally (`Ref` to a
parameter, another ALB's `DNSName`, `Fn::Join`, `Fn::ImportValue`, …) skips
the whole rule with a warning rather than dropping the condition, which would
widen the rule.

Cloud-HTTPS listeners are served over plain HTTP locally by default. The
listener-rule pipeline (path / host / header / method / query / source-ip
matching, weighted forwards, redirect / fixed-response, `authenticate-*`
gating, WebSocket upgrades) does not depend on TLS, and the ALB itself owns
TLS termination at the edge — the container behind it speaks plain HTTP in
either world. `X-Forwarded-Proto` is stamped as `https` for these listeners
(and the redirect `#{protocol}` default resolves to `https`) so the upstream
app still observes the deployed listener protocol. A warning lists each
cloud-HTTPS listener that is being served as HTTP locally so the degradation
is never silent.

Pass `--tls` (or `--tls-cert` / `--tls-key`, which imply `--tls`) to opt in to
real TLS termination locally. Under `--tls` the front-door uses the
user-supplied cert pair, or an auto-generated self-signed cert cached under
`~/.cache/cdk-local/alb-https/` when neither is supplied. The deployed
Listener's `Certificates[]` ACM ARNs are not fetched — ACM private keys are
not retrievable by design, so the local front-door always uses its own cert.
Clients should use `curl --insecure` (or trust the generated cert). The
`SslPolicy` cipher policy is not enforced; the upstream is dialed over plain
HTTP (TLS terminated at the front-door, not re-encrypted).

`authenticate-cognito` and `authenticate-oidc` actions are enforced locally
with a Bearer-JWT check — the same `iss` + `aud` + `exp` + signature pipeline
`cdkl start-api`'s JWT authorizers use, against either the Cognito direct
JWKS URL (`AuthenticateCognitoConfig.UserPoolArn` is split into `<region>` +
`<userPoolId>`) or the OIDC `Issuer`'s discovery URL. Missing / invalid token
answers `401 Unauthorized` with a `WWW-Authenticate: Bearer realm="..."`
header. `--bearer-token <jwt>` injects a default token when the inbound
request has none — handy for `curl` against a `cdkl start-alb` boot. The
deployed ALB also accepts an already-signed-in browser via the
`AWSELBAuthSessionCookie-*` cookie; the local front-door treats the presence
of that cookie as a pass-through (no JWT check) so a browser session that
authenticated through the cloud ALB keeps working against the local
front-door. `--no-verify-auth` disables every guard on the listener (every
request passes). A listener's `MutualAuthentication` (mTLS) is not enforced
locally — its trust store lives in the deployed account — so such a listener
warns at startup and serves its routes without a client certificate check.

A declared `authenticate-*` action is never dropped. When `UserPoolArn` /
`UserPoolClientId` (Cognito) or `Issuer` / `ClientId` (OIDC) is an intrinsic
— the normal shape for `ListenerAction.authenticateCognito({ userPool,
userPoolClient, ... })`, which emits `Fn::GetAtt <Pool>.Arn` and
`Ref <Client>` — it is resolved from the deployed stack once a state source
loads (`--from-cfn-stack`, or a host-provided state provider), and the guard
then verifies exactly as one with literal values would. A field that cannot
be resolved (no state source, no record for the resource, a value that is
not a Cognito user pool ARN or an `http://` / `https://` issuer, an empty
string, or a missing `AuthenticateCognitoConfig` / `AuthenticateOidcConfig`)
leaves the route on a placeholder guard, with a warning: a request without a
Bearer token still answers `401`, but a Bearer token is admitted without
verification (the JWKS pass-through below), and so is a request carrying an
`AWSELBAuthSessionCookie-*` cookie, exactly as on a resolved guard. An
`http://` issuer is verified like an `https://` one: the deployed ALB rejects
a plain-`http://` issuer, so it only ever names a local test IdP. A listener rule
that carries, or may carry, an `authenticate-*` action (one whose `Type` is an
intrinsic, or a whole `Actions` value that is not a literal array, counts) is
never skipped, so its requests never fall through to an unguarded
lower-priority rule or the listener default. Each part of such a rule that the
template does not determine widens to the largest set it could stand for, with
a warning: a `ListenerArn` that is an intrinsic referencing in-stack listeners
(for example an `Fn::If` over two listeners, or an `Fn::Sub` / `Fn::Join` /
`Fn::Select` naming one) puts the rule on every one of those listeners; a
`Priority` that is not a literal integer 1-50000 sorts
it before every other rule; a condition cdk-local cannot evaluate (an
unsupported field, a value that is not a literal string, a whole `Conditions`
value that is not a literal array) is dropped and the rule answers `503` (no
guard) over its remaining conditions, or over every request reaching its
priority when none is left; a rule with no condition to route on (no
`Conditions`, an empty list, entries that are not objects, empty `Values`)
answers `503` over every request reaching its priority; and an action that
cannot be served (an intrinsic `Type`, a non-array `Actions`, an
`authenticate-*` action with no locally servable terminal action such as a
`forward` to a target group outside the stack or an unsupported `Type`) makes
the rule answer `503`. Dropping a part only widens what is guarded or denied
locally. A rule whose `ListenerArn` references no in-stack listener (a literal
ARN, an `Fn::ImportValue`, a `Ref` to a parameter, as for a rule on
`ApplicationListener.fromListenerAttributes(...)`) belongs to another stack's
listener and is not served, with a warning when it carries an `authenticate-*`
action. A rule with no `authenticate-*` action keeps the earlier
behaviour: it is skipped, with a warning, when a condition or its action cannot
be evaluated, and sorts after every literal-priority rule when its `Priority`
is not a literal. On the listener's default action, the same cases mean the
default is not served (a request no rule matches is refused). When only the client id is
unresolved, the token's signature, `iss` and `exp` are verified and its
audience is not. Pass `--from-cfn-stack` for real verification, or
`--no-verify-auth` to serve the route without a guard (the guards are then
not resolved at all, and no intrinsic-resolution warnings are printed; the
parse-time warnings, such as an invalid literal or an intrinsic `Type`, still
appear, and a rule kept as a `503` deny above still answers `503`). When a state source is active
but the stack's state does not load, the warning names the cause. The guards are
resolved once at boot, so restart `cdkl start-alb` after deploying the
stack — `--watch` does not rebuild the front-door.

**JWKS / OIDC discovery unreachable → token accepted without verification.**
When the upstream JWKS endpoint (Cognito) or OIDC discovery URL is
unreachable, the verifier falls back to pass-through accept (every Bearer
token is accepted) to keep local dev iterating through transient network
glitches / VPN drops / proxy outages — the same trade-off `cdkl start-api`
makes for unreachable Cognito JWKS. Note that this read honors
`HTTPS_PROXY` / `HTTP_PROXY` with `NO_PROXY` exemptions like every other
AWS-bound request cdk-local makes (see the README's "Corporate proxy"
section), so on a machine whose only egress is a forward proxy, setting
those variables is what keeps the read out of this fallback -- a proxy that
is itself down, or one terminating TLS without `NODE_EXTRA_CA_CERTS`, still
lands here. The fallback emits a `warn` line
naming the unreachable URL and re-emits it every 5 minutes per URL (#247).
A long-running `cdkl start-alb --watch` session therefore keeps surfacing
the degraded-auth state every 5 minutes rather than silently accepting
tokens for the rest of the run after the first warn fires. Do NOT rely on
this fallback in any shared environment — the dev machine accepts every
token, including forged ones.

**WebSocket `Upgrade`** is proxied for ECS forward targets. The inbound
upgrade request goes through the same `route()` callback as a regular
HTTP request, so listener rules (path / host / header / method /
query-string / source-ip) AND auth gates apply identically before the
upgrade is accepted. After matching, the client's raw TCP socket is
bridged to the picked replica with `Upgrade` / `Connection: Upgrade` /
`Sec-WebSocket-*` headers preserved verbatim (RFC 7230 marks `Upgrade`
as hop-by-hop, but the proxy MUST forward it for the handshake — nginx
/ haproxy / ALB all do). `X-Forwarded-For` / `X-Forwarded-Proto` /
`X-Forwarded-Port` are stamped. A Lambda target group answers `502`
on upgrade (mirrors ALB itself — Lambda TGs do not support WebSocket).
A `redirect` / `fixed-response` action answers with a regular HTTP/1.1
response over the raw socket (no upgrade), matching how a browser's WS
client surfaces such responses.

Out of scope:

- The full OAuth roundtrip (redirect to the IdP's authorize endpoint,
  callback, AWSELBAuthSessionCookie issuance) is NOT reproduced. The local
  front-door accepts a Bearer JWT or an already-issued session cookie; it
  does not mint one. To exercise the deployed sign-in flow, hit the
  deployed ALB once and reuse the cookie locally.
- ALB Mutual TLS (`MutualAuthentication.Mode: verify`) — tracked separately.
- Sticky sessions (`stickiness.enabled`) — round-robin only.
- gRPC / HTTP/2 target groups (`ProtocolVersion: GRPC` / `HTTP2`) — the
  front-door is HTTP/1.1 only.
- Health-check probes (`HealthCheckPath` / `Matcher`) — the pool is naive
  and does not gate draining on health.

The local front-door binds the request's `socket.remoteAddress` as the
source IP, so a `source-ip` CIDR narrower than `127.0.0.0/8` will not match
traffic that comes in on `127.0.0.1` — exercise such rules from a real
remote, or use a permissive loopback CIDR for local smoke tests.

### `cdkl start-alb` exit codes

- `1` — startup failure (Docker missing, target not an application ALB, no
  frontable ECS service behind it, port bind failure) OR uncaught exception.
- `130` — stopped by SIGINT (`^C`).
- `143` — stopped by SIGTERM. Both are the shell convention (128 + the signal
  number) and follow the same graceful shutdown; a clean stop is not `0`.
  The shutdown is armed before synth, so a signal during start-up removes
  what was already started: the shared network and its metadata sidecar,
  and each Lambda target container (a `docker run` still in flight is
  waited for and removed).

## `cdkl start-cloudfront` (serve a CloudFront distribution locally)

`cdkl start-cloudfront <target>` reproduces a CloudFront distribution's
**viewer-request → origin → viewer-response** pipeline on a local HTTP
(or HTTPS) server, so a URL-rewrite / routing / SPA-fallback change is
verifiable in seconds instead of a deploy. A CloudFront Function is your
own application compute — a few lines of rewrite JS — and this command
runs it wired to the actual origin content (default root object, the
real keys, index / error-page fallback), which is exactly the end-to-end
connection a unit test of the function alone cannot exercise.

Three origin kinds are served:

- an **S3 origin** — the static-site / SPA shape; the functions run
  in-process and the origin content is served from local files (the
  BucketDeployment source asset; no Docker). When there is no local
  BucketDeployment source — the front/back-split case where the CDK repo
  defines the distribution + bucket but the static files are uploaded out
  of band by a separate frontend repo / pipeline — `--from-cfn-stack`
  resolves the deployed bucket's name from state and serves it by reading
  from **real S3 on demand** (a request-time `GetObject` per touched key,
  no pre-sync, so a large CDN bucket is fine);
- a **Lambda Function URL origin** (`origins.FunctionUrlOrigin`) — the
  backing Lambda is your own application compute, run locally in a real
  RIE container (the same machinery `cdkl invoke` uses) and invoked with
  the Function URL request/response shape, so a CDN-fronted Lambda (SSR /
  API behind CloudFront) is testable end to end;
- a **Lambda Web Function endpoint origin** (an `HttpOrigin` on a
  `WebFunctionEndpoint`'s `DomainName`, usually behind an OAC of origin
  type `lambda`) — the revision the endpoint weights pick runs locally
  exactly as [`cdkl start-web-function`](#cdkl-start-web-function-serve-a-lambda-web-function-locally)
  runs it (its code from cdk.out, its `ServiceConfig` environment) and the
  origin request is forwarded to it over HTTP, so the distribution's own
  behaviors — the response headers policy, path behaviors, CloudFront
  Functions, Lambda@Edge — are testable in front of the web function.

A pure-S3 distribution needs no Docker; a Function URL origin boots one
Lambda container and a Web Function endpoint origin one server container.

It does NOT emulate the managed CloudFront service: other custom (non-S3,
non-Lambda) origins and the 2.0 `cf.fetch` origin API are out of scope
(warn-and-skip; a request routed to one returns 502). A behavior's
**Lambda@Edge** functions (`LambdaFunctionAssociations`) ARE run — each is
real Lambda code, booted in a real RIE container and invoked at its event
point (see the Lambda@Edge resolution bullet below). A CloudFront Function's
**KeyValueStore** reads (`cf.kvs().get(key)`) ARE reproduced — backed by the
deployed store (`--from-cfn-stack`) or a local JSON map (`--kvs-file`); see the
KeyValueStore resolution bullet below. A Function URL origin
Lambda (and a Web Function origin revision, as under `start-web-function`)
gets the **same container environment as a direct `cdkl invoke`**:
its declared `Environment.Variables` are injected, `--from-cfn-stack [name]`
substitutes intrinsic env values against a deployed stack, and
`--assume-role [arn]` injects the deployed execution role's STS credentials
(see the options table). Without a state-source flag the dev shell's
credentials are forwarded and intrinsic env values are dropped (warn-per-key),
matching `cdkl invoke`. A Function URL with `AuthType: AWS_IAM` is served only
the way CloudFront can reach it: with no Origin Access Control signing for it
(none, or `SigningBehavior: never`) every request to that origin answers `403`
`{"Message":"Forbidden"}`, as Lambda does; behind a `no-override` or imported
OAC a request that carries its own `Authorization` answers `403` (cdk-local
cannot verify that signature), and one without is served; behind an `always`
OAC every request is served. Each restricted origin is warned at startup.
Response streaming is invoked buffered. Without `--tls`, a behavior whose
`ViewerProtocolPolicy` is `https-only` or `redirect-to-https` is warned at
startup and served over plain HTTP. A cache behavior with restricted viewer
access (`TrustedKeyGroups` / `TrustedSigners`) answers every request `403`
with the `MissingKey` error body, before any function or origin runs: signed
URLs and signed cookies are not verified locally, so such a behavior is denied
rather than served unsigned. A warning at startup names the behavior.

### Resolution model

`start-cloudfront` resolves the distribution you name →
its `DistributionConfig`:

- **Behaviors** — `DefaultCacheBehavior` + each `CacheBehaviors[]` entry.
  A request is matched against the `CacheBehaviors[]` path patterns (the
  ALB `*` / `?` glob) in declared order, falling back to the default
  behavior.
- **CloudFront Functions** — each behavior's `FunctionAssociations[]`
  (`{Fn::GetAtt: [<fn>, FunctionARN]}`) → the `AWS::CloudFront::Function`'s
  inline `FunctionCode`, compiled once and run per request in a `node:vm`
  sandbox (`cloudfront-js-1.0` / `2.0`; async handlers awaited). A
  viewer-request function returning a `statusCode` short-circuits with a
  generated response (redirect / fixed body); otherwise the rewritten
  request continues to the origin. A viewer-response function then runs
  over the origin response. The sandbox reproduces the
  CloudFront-Functions-2.0 runtime built-ins a bare `node:vm` lacks — the
  `Buffer`, `atob` / `btoa`, `TextEncoder` / `TextDecoder` globals and a
  `require` for the `crypto` / `querystring` / `buffer` modules (Node-backed)
  — so a function that uses, e.g., `Buffer.from(...).toString('base64')` for a
  Basic-Auth check runs locally instead of failing with `Buffer is not
  defined`. `fs` / `process` / timers / network / `eval` are not provided as
  globals (a `ReferenceError`, matching the restricted runtime); the vm is a
  fidelity sandbox, not a security boundary (moot — the function is your own
  code run locally).
- **Lambda@Edge** — each behavior's `LambdaFunctionAssociations[]`
  (`{EventType, LambdaFunctionARN, IncludeBody}`) → the
  `AWS::Lambda::Function` behind the association's `AWS::Lambda::Version`,
  booted once in a warm RIE container (the same machinery a Lambda Function
  URL origin uses — same `cdkl invoke` container env). The function is
  invoked at its event point with the Lambda@Edge event
  (`{ Records: [{ cf: { config, request, response } }] }`). All four event
  types run in pipeline order: `viewer-request` / `origin-request` (before
  the origin fetch — either may short-circuit with a generated `response` or
  rewrite the `request` — `uri` / `method` / `headers` / `querystring` /
  body) → origin → `origin-response` / `viewer-response` (modify the
  response `status` / `headers` / body). `IncludeBody` surfaces the request
  body (base64). Out of scope: the `request.origin` rewrite block (the local
  origin is fixed by the resolved behavior) and the edge size / timeout
  tiers. An imported / cross-region `EdgeFunction` ARN that does not resolve
  to a local `AWS::Lambda::Function` is warn-and-skipped.
- **KeyValueStore (`cf.kvs()`)** — a 2.0 function that opens with
  `import cf from 'cloudfront'` and reads `cf.kvs().get(key)` / `exists(key)`
  is run with that `import` stripped and a `cf` module injected into the
  sandbox. Each read is served by one of two bindings:
  - **`--from-cfn-stack`** — the function's
    `FunctionConfig.KeyValueStoreAssociations[].KeyValueStoreARN` resolves to
    the deployed `AWS::CloudFront::KeyValueStore` (its physical id from
    `ListStackResources` is the store NAME, looked up to its ARN via the
    control-plane `ListKeyValueStores`), and the read hits the real
    `cloudfront-keyvaluestore` `GetKey` data-plane API. The deployed store's
    data is read live — exactly like a Lambda reaching a real managed service.
  - **`--kvs-file <key>=<file.json>`** — a local
    `{ "key": "value" }` map backs the reads with no AWS (the AWS-free escape
    hatch, symmetric with `--origin`). The key is a KeyValueStore handle — its
    `AWS::CloudFront::KeyValueStore` resource logical id, its construct path
    (e.g. `MyStack/RoutesKvs`), or its bare construct id (e.g. `RoutesKvs`) —
    so you don't have to synth + grep for the hash-suffixed logical id. An
    unrecognized key fails fast listing the distribution's KeyValueStore
    candidates.

  A read with neither binding fails with an actionable error naming both
  flags. `cf.kvs().meta()` / `count()` and KVS writes are not reproduced.
- **CORS (ResponseHeadersPolicy)** — a behavior's `ResponseHeadersPolicyId`
  → the `AWS::CloudFront::ResponseHeadersPolicy`'s `CorsConfig` is
  reproduced at the edge, per behavior. A matching `OPTIONS` preflight is
  answered with the canonical `204` + `Access-Control-Allow-*` headers
  before the origin is hit; an actual response gets
  `Access-Control-Allow-Origin` (+ `Vary: Origin` / `Allow-Credentials` /
  `Expose-Headers`) added last, mirroring `CorsConfig.OriginOverride`. This
  is what makes a browser fetch from an allowed origin work locally when
  CORS is owned by CloudFront (not by the origin Lambda / S3). Origin
  matching is literal-or-`*` — a wildcard-subdomain entry
  (`https://*.example.com`) is not matched, and an AWS-managed policy id
  (a literal, not a `{Ref}` to a local policy) cannot be fetched so its
  CORS is skipped. The CORS headers are always applied last, so
  `CorsConfig.OriginOverride: false` is not distinguished from `true`
  (an origin that emits its own `Access-Control-Allow-Origin` is still
  overridden locally).
- **Security, custom and remove headers (ResponseHeadersPolicy)** — the same
  policy's `SecurityHeadersConfig` (`Strict-Transport-Security`,
  `Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`, `X-XSS-Protection`), `CustomHeadersConfig` and
  `RemoveHeadersConfig` are applied to an origin response and to a
  Lambda@Edge request-stage generated response (the same responses that get
  the CORS headers), after the viewer-response function and Lambda@Edge
  response stages: the remove list first, then each header honoring its
  `Override` (`true` replaces the origin's header, `false` adds it only when
  the origin sent none). A viewer-request CloudFront Function's generated
  response and the CORS preflight `204` do not get them. An entry whose value
  is a CDK token (not a literal in the template) is skipped with a warning.
  `Strict-Transport-Security` is sent over plain HTTP too, so a test can
  assert on it (browsers ignore it there).
  `ServerTimingHeadersConfig` is not applied: its metrics describe the
  CloudFront edge and cache, which do not exist locally. An AWS-managed
  policy id is not fetchable, so none of its headers are applied.
- **S3 origin → local content** — the behavior's `TargetOriginId` → the
  origin's bucket (`{Fn::GetAtt: [<bucket>, RegionalDomainName]}`) → the
  `Custom::CDKBucketDeployment` custom resource whose
  `DestinationBucketName` is that bucket → its `SourceObjectKeys` → the
  staged asset directory in the cloud assembly (the same files that would
  be uploaded). `DefaultRootObject` is applied at `/` only — CloudFront
  does NOT auto-index sub-paths (that is what a rewrite function does).
  `CustomErrorResponses` (e.g. `403 → /index.html`) provide the SPA
  fallback for a missing key.
- **S3 origin → deployed bucket (real S3)** — when the above finds NO
  local BucketDeployment source (the front/back-split case: files uploaded
  out of band), `--from-cfn-stack` resolves the origin's bucket NAME and the
  origin is served by reading the **deployed bucket from real S3 on demand**.
  The bucket name is resolved in priority order: a same-stack CDK bucket's
  physical id from `ListStackResources`; else a literal bucket name parsed
  from the origin's `DomainName` (an external / imported-by-name bucket whose
  domain is `<bucket>.s3...amazonaws.com`); else — when the name is a pure
  intrinsic (a `Ref` parameter / cross-stack import) — from the deployed
  distribution via `cloudfront:GetDistributionConfig`. The read itself is a
  request-time `GetObject`
  per touched key — no pre-sync, so a CDN bucket with 100k objects is fine;
  the fetched bytes live only in memory for that one request). The same
  URI→key / `DefaultRootObject` / `CustomErrorResponses` resolution applies
  — only the byte source changes from a local file to S3. Selection is
  automatic per origin: a local BucketDeployment source wins (your latest
  in-repo edits), else this deployed-S3 path under `--from-cfn-stack`, else
  the `--origin <id>=<dir>` override. An `AccessDenied` (an OAC-locked
  bucket the dev credentials cannot read) warns once with the `--origin`
  escape hatch. Reads use the `--profile` / default credential chain; the
  S3 readers are boot-time only (re-applied to a `--watch` reload, not
  rebuilt). By default every request re-reads (always current); `--cache-origin`
  opts into an in-memory read-through cache of fetched objects for the session,
  cleared on each `--watch` reload.
- **Lambda Function URL origin → local invoke** — the origin's
  `DomainName` (`{Fn::Select: [2, {Fn::Split: ['/', {Fn::GetAtt: [<url>,
  FunctionUrl]}]}]}`) → the `AWS::Lambda::Url` → its `TargetFunctionArn`
  (a `Ref` or `{Fn::GetAtt: [<fn>, Arn]}`) → the backing
  `AWS::Lambda::Function`. One warm RIE container per backing function is
  booted at start-up (only when such an origin exists) and stopped on
  shutdown. A request routed there is translated into a Function URL
  (payload v2.0) event, invoked, and the response (status / headers /
  body / `cookies`) becomes the origin response — the viewer-response
  function still runs over it. The container is boot-time only: a `--watch`
  reload re-synths the viewer functions + S3 origins but does NOT rebuild
  it (restart to pick up a new Function URL origin or a code change).
- **Lambda Web Function endpoint origin → local server** — the origin's
  `DomainName` (`{Fn::GetAtt: [<endpoint>, DomainName]}`) → the
  `AWS::Lambda::WebFunctionEndpoint` → the revision its `RevisionWeights`
  pick (the highest weight; weighted routing is not emulated, warned at
  boot) → its code
  (a cdk.out file asset, or the `BucketDeployment` `extract: false` object
  key) and `ServiceConfig` environment, resolved as `start-web-function`
  resolves them. An endpoint whose `AuthType` is not `ApplicationManaged`
  (a non-literal one included) is reachable through CloudFront only via an
  Origin Access Control signing `always-amz-auth`, the one behavior Lambda
  supports for Web Function origins
  ([CloudFront guide](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda-web.html)):
  with one (or an imported OAC, assumed to sign) the origin is served; without
  it every request answers `403` `{"Message":"Forbidden"}`, warned at boot. One server container per endpoint is booted at start-up
  on an OS-assigned port, at the runtime's cloud architecture
  (`linux/arm64`; there is no `--platform` here), and removed on
  shutdown; a server that fails to come up stops start-up. A request
  routed there is forwarded as the origin request — method, path, query
  string, body and every viewer header, minus hop-by-hop ones, with `Host`
  set to the local server's address and the client address appended to
  `X-Forwarded-For` — and the buffered response becomes the origin response.
  The behavior's origin request policy, the origin's custom headers and its
  `OriginPath` are not applied. An unreachable server
  answers 502 and one slower than the origin's `OriginReadTimeout`
  (default 30 s) 504. The OAC's SigV4 signing has no local counterpart and
  is skipped. Boot-time only, like a Function URL origin.

### Target resolution

- `Stack/Dist` (display path), an ancestor prefix, or `Stack:LogicalId`;
  single-stack apps may omit the stack prefix ([a `cdk.Stage` stack counts](#target-resolution)). Omit
  `<target>` in a TTY to pick interactively.
- The target MUST resolve to an `AWS::CloudFront::Distribution`. One
  distribution per invocation.

### Options

On top of the [common flags](#common-flags):

| Flag | Default | Behavior |
| --- | --- | --- |
| `--port <port>` | `0` (auto-allocate) | Host port for the local server. |
| `--host <host>` | `127.0.0.1` | Bind address. |
| `--origin <originId=dir>` | — | Point a distribution origin at a local directory (repeatable). Use when cdk-local cannot resolve the origin's BucketDeployment source automatically AND you do not want the deployed-S3 read-through (content uploaded out of band, or a non-CDK bucket). Wins over both the BucketDeployment source and the `--from-cfn-stack` deployed-S3 path. |
| `--kvs-file <key=file.json>` | — | Back a CloudFront Function's KeyValueStore reads (`cf.kvs().get()`) with a local JSON map (repeatable). The key is a KeyValueStore handle — its `AWS::CloudFront::KeyValueStore` resource logical id, its construct path (`MyStack/RoutesKvs`), or its bare construct id (`RoutesKvs`); the file is a flat `{ "key": "value" }` object path. The AWS-free alternative to `--from-cfn-stack`, which instead reads the deployed store via `GetKey`. |
| `--tls` | off | Terminate real HTTPS. Uses `--tls-cert` / `--tls-key` when supplied, else an auto-generated self-signed cert (cached under `$XDG_CACHE_HOME/cdk-local/alb-https/`; requires `openssl` on PATH). Implied by `--tls-cert` / `--tls-key`. |
| `--tls-cert <path>` | unset | PEM server certificate. Implies `--tls`; must be set with `--tls-key`. |
| `--tls-key <path>` | unset | PEM server private key matching `--tls-cert`. Implies `--tls`; must be set with `--tls-cert`. |
| `--no-pull` | off | Skip `docker pull` for a Lambda Function URL / Web Function endpoint origin's base image (use the locally cached image), including `public.ecr.aws/lambda/provided:al2023`, which the Runtime Interface Emulator mounted into a container-image Lambda origin is copied out of. No effect on a pure-S3 distribution. |
| `--from-cfn-stack [name]` | off | Bind to a deployed CloudFormation stack (`ListStackResources`). Serves an S3 origin that has NO local BucketDeployment source from its deployed bucket, read from real S3 on demand (the front/back-split case — see the S3 origin → deployed bucket bullet above), AND resolves a Function URL origin / Lambda@Edge function's or a Web Function origin revision's intrinsic env vars to the deployed physical IDs / exports. Bare form uses the resolved stack name; pass a value when the CFn stack name differs. Same semantics as `cdkl invoke --from-cfn-stack`. |
| `--cache-origin` | off | For a deployed-S3 origin (served from real S3 under `--from-cfn-stack`): keep fetched objects in memory for the session as a read-through cache instead of re-`GetObject`-ing on every request — faster repeat reads / fewer S3 GETs. An out-of-band S3 content change is NOT reflected until a `--watch` reload (which clears the cache) or a restart. Off by default (every request re-reads, always current). Because it only feeds the deployed-S3 reader, it has no effect without `--from-cfn-stack` — passing it alone logs a boot-time WARN (it is harmless, just a no-op). This is the local object cache, NOT CloudFront CDN / TTL caching. |
| `--stack-region <region>` | unset | Region of the state record to read; used with `--from-cfn-stack` as the CFn client region. |
| `--env-vars <file>` | unset | SAM-shape JSON env-var overrides for the Lambda Function URL origins' backing functions and the Lambda Web Function endpoint origins' revisions — the same file and merge as `cdkl invoke --env-vars` ([override keys](#--env-vars-override-keys)): `Parameters` for every such origin, a function's or revision's logical ID / construct path for one, `null` removes a variable. Applied after `--from-cfn-stack` substitution. Not applied to Lambda@Edge functions (AWS does not allow environment variables on them); a distribution with no Function URL / Web Function origin logs a WARN that the flag has no effect. |
| `--assume-role [arn]` | off | Assume a Function URL origin Lambda's deployed execution role (or a Web Function origin revision's `ServiceConfig.ExecutionRoleArn`, as `start-web-function --assume-role` does) and forward STS temp credentials into its container. `--assume-role <arn>` (explicit); `--assume-role` (bare, auto-resolves from state — requires `--from-cfn-stack`); `--no-assume-role` (opt out). Same semantics as `cdkl invoke --assume-role`. |
| `--emulate-role-via <arn>` | — | When the `--assume-role` AssumeRole is refused with `AccessDenied`, emulate the role's permissions through this role (see [role permission emulation](#a-refused---assume-role-role-permission-emulation)). Not needed for IAM user credentials. |
| `--watch` | off | Hot reload: re-synth + re-resolve the distribution and atomically swap the in-memory routing model when the CDK app's source changes (honors `cdk.json` `watch.include` / `watch.exclude`; `cdk.out`, `cdk.context.json`, `node_modules`, `.git` always excluded). The listening socket is never recreated; a synth failure keeps the previous version serving (warn-and-continue). A Function URL origin's RIE container and a Web Function origin's server container are NOT rebuilt on reload (boot-time only). |

```bash
# Serve a static-site distribution; pick interactively in a TTY
cdkl start-cloudfront
# or name it:
cdkl start-cloudfront MyStack/SiteDist --port 8080
# then: curl http://127.0.0.1:8080/        (default root object)
#       curl http://127.0.0.1:8080/foo/    (viewer-request rewrites -> /foo/index.html)

# Iterate on the rewrite function with hot reload
cdkl start-cloudfront MyStack/SiteDist --port 8080 --watch

# Point an origin at a local build dir when the source can't be resolved
cdkl start-cloudfront MyStack/SiteDist --origin SiteOrigin=./dist

# Front/back split: no local content in this repo — serve the deployed
# bucket from real S3 on demand (resolves the bucket from the deployed stack)
cdkl start-cloudfront MyStack/SiteDist --from-cfn-stack

# Serve a distribution fronting a Lambda Function URL (boots a Lambda
# container); --no-pull reuses the cached base image
cdkl start-cloudfront MyStack/ApiDist --port 8080 --no-pull
# then: curl http://127.0.0.1:8080/        (CloudFront -> Function URL -> your Lambda)

# Serve a distribution fronting a Lambda Web Function endpoint (boots the
# endpoint's revision in a server container)
cdkl start-cloudfront MyStack/WebDist --port 8080
# then: curl http://127.0.0.1:8080/        (CloudFront -> endpoint -> your web function)

# Point a Web Function origin at local APIs instead of the deployed URLs its
# revision's ServiceConfig env names (./web.json: {"MyStack/WebRevision":
# {"NUXT_PUBLIC_API_URL": "http://localhost:8088"}})
cdkl start-cloudfront MyStack/WebDist --port 8090 --env-vars ./web.json

# Back a CloudFront Function's cf.kvs().get() reads with a local JSON map
# (./routes.json is a flat { "key": "value" } file)
cdkl start-cloudfront MyStack/SiteDist --kvs-file RoutesKvs=./routes.json

# Or read the DEPLOYED KeyValueStore via the GetKey API
cdkl start-cloudfront MyStack/SiteDist --from-cfn-stack
```

### `cdkl start-cloudfront` exit codes

- `1` — startup failure (target not a distribution, port bind failure,
  TLS material error) OR uncaught exception.
- `130` — stopped by SIGINT (`^C`).
- `143` — stopped by SIGTERM. Both are the shell convention (128 + the signal
  number) and follow the same graceful shutdown; a clean stop is not `0`.
  A signal during start-up removes the Function URL / Lambda@Edge / Web
  Function origin containers already started (a `docker run` still in flight
  is waited for and removed).

## `cdkl start-web-function` (serve a Lambda Web Function locally)

`cdkl start-web-function <target>` serves an AWS Lambda Web Function from the
CDK app on a local port until `^C`. A web function is a plain HTTP server, so
there is no event to send: run it, then point `curl` or a browser at it.

```bash
cdkl start-web-function MyStack/Endpoint             # the endpoint's highest-weight revision
cdkl start-web-function MyStack/WebFn --port 3000    # a function with one revision (or one endpoint)
cdkl start-web-function MyStack/Endpoint --revision RevV1   # pin a revision
cdkl start-web-function MyStack/Endpoint --from-cfn-stack --assume-role
```

**Target.** An `AWS::Lambda::WebFunction`, `AWS::Lambda::WebFunctionEndpoint` or
`AWS::Lambda::WebFunctionRevision`, by display path or stack-qualified logical
ID. Exactly one revision is served: `--revision <logicalId>` when given; else
the target revision; else the endpoint's highest `RevisionWeights` entry (the
first listed on a tie); else the function's only revision, or the revision its
only endpoint weights highest. A function with several revisions and no single
endpoint fails, listing them.

**Code.** `BuildConfig.CodeConfig.S3Object` must be a CDK asset of this app —
an `s3assets.Asset` passing `asset.s3BucketName` / `asset.s3ObjectKey` — which
cdk-local matches to the staged directory (or `.zip`) in cdk.out by object key.
A `BucketDeployment` with `extract: false` that copies the bundle into a bucket
of the app's own also works: a `Key` of `Fn.select(i, deployment.objectKeys)`
resolves to that deployment's i-th source asset (`s3deploy.Source.asset(...)`),
since the deployment copies the zip unchanged. The same selection on a
deployment that extracts its sources (`extract` unset or `true`), or that sets
a `destinationKeyPrefix` (the zip lands under the prefix while `objectKeys`
omits it), is refused — no object has that key, so Lambda could not read it
either. Deployed code is
never downloaded: an `S3Object` that matches no local asset fails naming the
bucket and key, any other non-literal `Key` fails showing it, and a
`CodeConfig` key other than `S3Object` fails naming the key.

**Runtime.** `nodejs24.x` runs in `public.ecr.aws/lambda/nodejs:24` — the Lambda
Amazon Linux userland, so a bundle's native modules load as they do in the
cloud — with the image's Runtime Interface Emulator entrypoint replaced by
`node`, which runs `index.js` from the package root, or the file
`AWS_LAMBDA_NODEJS_ENTRYPOINT` names. The bundle must carry its own
`node_modules`. Another runtime fails naming the supported set. The container's
default platform is the runtime's cloud architecture (`linux/arm64` for
`nodejs24.x`); `--platform linux/amd64` runs it natively on an x86 host.
The same revision serve backs a [`start-cloudfront`](#cdkl-start-cloudfront-serve-a-cloudfront-distribution-locally)
Web Function endpoint origin, at the default platform.

**Serving.** The server must listen on the `host:port` in
`AWS_LAMBDA_HTTP_ENDPOINT` (`0.0.0.0:8080` in the container); `--port` (default:
a free port) and `--host` (default `127.0.0.1`) choose where it is published.
Concurrent requests go straight to the server. The command waits until the
server answers an HTTP request (one `GET /`, any status, each probe allowed up
to 10 s) before printing `Server listening on http://127.0.0.1:<port>`. A
container that exits first, or a server that does not answer within `--timeout`
(default 60000 ms), fails with the container's last output lines — the error
says whether it never accepted a connection or accepted and was slow to answer.
If the server exits while serving, the command exits non-zero with its last
output lines. The container is removed on every exit path, including SIGINT /
SIGTERM.

**Environment and credentials.** `ServiceConfig.EnvironmentVariables` reach the
container through the same resolution as `cdkl invoke`: `--env-vars` overrides
(keyed by the revision's logical ID or construct path), `--from-cfn-stack`
intrinsic substitution, `{{resolve:...}}` references, and the developer's
credentials or `--assume-role` STS credentials. Bare `--assume-role` assumes the
revision's `ServiceConfig.ExecutionRoleArn`: a literal role ARN as written, or
the `Fn::GetAtt` / `Ref` CDK synthesizes, resolved against the deployed stack
under `--from-cfn-stack` (the role's name and `Path` plus the caller's account).
Without a state-source flag an intrinsic role cannot be resolved, so pass the
ARN explicitly. A refused assume is emulated ([role permission emulation](#a-refused---assume-role-role-permission-emulation), `--emulate-role-via <arn>`).
`AWS_LAMBDA_FUNCTION_NAME` is the function's name.

**Not reproduced (warned once at boot, never a failure).**
`EgressNetworkConnectorArn` (the container uses Docker's default network);
endpoint types other than `HomeRegion`; and weighted traffic splitting (every
request goes to the one served revision, which the warning names).

**IAM-authenticated endpoints.** An endpoint whose `AuthType` is not
`ApplicationManaged` (a non-literal one included) makes Lambda authenticate
every request with IAM: it must be SigV4-signed and carry
`X-Amz-Content-SHA256`, else `403 Forbidden`
([Lambda guide](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-endpoint-access-control.html)).
`start-web-function` puts a gate on the requested port in front of the
container: a request reaches the server only when its signature verifies under
the AWS credentials cdk-local resolves for service `lambda` (and for the
endpoint's region, when the stack has a literal one or `--region` is given),
and that header carries the body's hex digest (`UNSIGNED-PAYLOAD` is refused);
anything
else, including a request signed with other credentials (which cannot be
verified locally) and a WebSocket upgrade, answers `403`
`{"Message":"Forbidden"}`. IAM policies are not evaluated, and the warning at
boot says so.

## `cdkl start-microvm` (run Lambda MicroVMs locally)

`cdkl start-microvm <target>` runs AWS Lambda MicroVMs from an
`AWS::Lambda::MicrovmImage` in the CDK app until `^C`: it builds the image's
`Dockerfile` once, starts `--count` containers (default 1), drives each one's
lifecycle hooks in the cloud's order, and serves each MicroVM on its own local
URL.

```bash
cdkl start-microvm MyStack/Image                              # one MicroVM on a free port
cdkl start-microvm MyStack/Image --count 3 --port 8000        # three MicroVMs on 8000, 8001, 8002
cdkl start-microvm MyStack/Image --run-hook-payload tenant-a  # the /run hook's runHookPayload
cdkl start-microvm MyStack/Image --proxy-port 5005            # make container port 5005 routable
cdkl start-microvm MyStack/Image --assume-role arn:aws:iam::123456789012:role/MicrovmExec
```

**Target.** An `AWS::Lambda::MicrovmImage` (the L1 `CfnMicrovmImage`), by
display path or stack-qualified logical ID.

**Code and build.** `CodeArtifact.Uri` must be the `s3://` URI of a CDK asset of
this app — an `s3assets.Asset` of a directory holding the `Dockerfile` and the
app, passing `asset.s3ObjectUrl` — which cdk-local matches to the staged
directory (or `.zip`, extracted) in cdk.out by object key. Deployed code is never
downloaded. The bundle must have a `Dockerfile` at its root; cdk-local builds it
with the local Docker engine (`docker build`, tagged
`cdkl-microvm-<asset hash>`; `--no-build-cache` adds `--no-cache`) for the
image's `CpuConfigurations` architecture (`ARM_64` -> `linux/arm64`, `X86_64` ->
`linux/amd64`; `--platform` overrides), and the container starts the app with
the image's own `ENTRYPOINT` / `CMD`. The Lambda container base
`public.ecr.aws/lambda/microvms:al2023-minimal` is published for arm64 only and
ships no language runtime, so on an amd64 host build from a multi-arch base or
pass `--platform`.

**Lifecycle.** For each MicroVM, in order: the container starts; `/ready` is
polled when enabled (503, or a refused connection while the app starts, is
retried until `ReadyTimeoutInSeconds`; any status other than 200 / 503 fails;
a request held open until the deadline fails, as it ends the cloud build) —
without a `/ready` hook the app must answer any HTTP request on `Hooks.Port`
(or 8080 with no hooks) within `--timeout`; `/validate` is polled the same way;
`/run` is POSTed once with `{"microvmId":"mvm-<uuid>","runHookPayload":"..."}`
and must answer 200 within `RunTimeoutInSeconds`. Only then does the front door
start and print `MicroVM <id> listening on http://127.0.0.1:<port>`. Hooks are
the POSTs to `/aws/lambda-microvms/runtime/v1/<hook>` on `Hooks.Port`; a hook
not `ENABLED` is skipped, and an enabled hook without a literal `Hooks.Port`
fails before anything is built. A hook without its own `TimeoutInSeconds` gets
`--timeout` (default 60000 ms), except `/terminate`, which gets 10 s. A failure
removes the containers and prints the container's last output lines.

**Front door (one per MicroVM).** `--port` (default: a free port) is the first
MicroVM's port and MicroVM *i* listens on `--port` + *i*; `--host` (default
`127.0.0.1`) is where they listen. A request goes to the container port in
`X-aws-proxy-port` when the header is present; else, for a WebSocket, the port
in a `lambda-microvms.port.N` subprotocol; else 8080 — the header wins over the
subprotocol, as on the cloud endpoint. Every `X-aws-proxy-*` header and the
MicroVM subprotocols (`lambda-microvms`, `lambda-microvms.authentication.*`,
`lambda-microvms.port.*`) are removed before the app sees the request, and a
WebSocket client that offered only MicroVM subprotocols gets `lambda-microvms`
selected in the `101`. Errors match the cloud endpoint's: `400` for a port value
that is not 1-65535, `403` for a port that is not reachable, `502` when the app
does not answer on the port.

**Which ports are reachable.** Each container publishes 8080, `Hooks.Port`, every
port its image `EXPOSE`s, and every `--proxy-port` (repeatable), each to its own
loopback host port; the front door forwards to those. Any other port answers
`403` naming the published set. The container ports are published rather than
reached on a Docker network because Docker Desktop does not route the host to
container IP addresses, and publishing only 8080 would make `X-aws-proxy-port`
unusable. `Hooks.Port` is therefore reachable through `X-aws-proxy-port` locally
too; whether the cloud endpoint routes to the hooks port is unverified, so do
not rely on it.

**Control endpoint.** Each front door reserves `/_cdkl/microvm`:

| Request | Effect |
| --- | --- |
| `GET /_cdkl/microvm` | `{"microvmId", "state", "ports"}` |
| `POST /_cdkl/microvm/suspend` | `/suspend` hook, then `docker pause` |
| `POST /_cdkl/microvm/resume` | `docker unpause`, then `/resume` hook; traffic flows after it answers 200 |
| `POST /_cdkl/microvm/terminate` | waits for an in-flight suspend / resume, unpauses, `/terminate` hook, then the container is removed; the last one ends the command (exit 0, not a signal stop) |

The control path answers only requests addressed to this front door, so a web
page in a browser cannot drive it; anything else is refused with `403`:

- `Host` must carry the front door's own port (a `Host` without a port means
  80) and an allowed name. Under a wildcard bind (`--host 0.0.0.0` / `::`) any
  IP literal or loopback name (`localhost`, `127.0.0.1`, `[::1]`) is allowed;
  under a loopback bind, the loopback names; under any other bind, only the
  bound host itself. Names compare case-insensitively.
- `Origin`, when present, must be `http://<that Host>` (so `Origin: null` is
  refused).
- `Sec-Fetch-Site`, when present, must be `same-origin` or `none`.

Requests to the app itself are not checked.

An action the state does not allow answers `409`, a hook failure `502`. While a
MicroVM is suspending, suspended or resuming its requests get `503`; with
`--auto-resume` (the idle policy's `autoResumeEnabled`) a request is held
instead — after an in-flight suspend, through ONE resume every held request
shares — and gets `502` if the resume fails. A failed `/resume` leaves it
suspended; a failed `/terminate` is reported and the container removed anyway.

**Shutdown.** SIGINT / SIGTERM calls `/terminate` on every running MicroVM,
then removes the containers (named `cdkl-microvm-<pid>-<index>-<random>`, run
without `--rm` so a crashed boot keeps its logs). A second signal is ignored
while containers are being removed. The command exits 130 on SIGINT and 143 on
SIGTERM. A container that exits on its own ends the
command non-zero with its last output lines.

**Environment and credentials.** `EnvironmentVariables` reach every container
through the same resolution as `cdkl invoke` (`--env-vars` keyed by the image's
logical ID or construct path, `--from-cfn-stack`, `{{resolve:...}}`), with the
developer's credentials forwarded. The execution role is a `run-microvm`
parameter, not part of the template, so `--assume-role` takes the ARN
explicitly. A refused assume is emulated
([role permission emulation](#a-refused---assume-role-role-permission-emulation),
`--emulate-role-via <arn>`).

**Not reproduced (warned once at boot, never a failure).** Each MicroVM is a
Docker container started fresh, not a MicroVM restored from the image
snapshot: state the app initializes before `/ready` answers 200 is **not**
shared across MicroVMs (each runs its own startup), there is no VM isolation,
and suspend freezes the processes in place rather than checkpointing memory.
`/validate` runs on the same container as `/ready` (the cloud uses a fresh
MicroVM from the built snapshot). Requests are accepted without
`X-aws-proxy-auth` (the JWE token is not checked). The idle policy
(`maxIdleDurationSeconds`, `suspendedDurationSeconds`) and
`maximumDurationInSeconds` are not emulated. `BaseImageArn` is always warned
(the build runs on the local Docker engine, not the managed MicroVM base OS);
`BaseImageVersion`, `EgressNetworkConnectors`, `AdditionalOsCapabilities`,
`Resources` sizing and `Logging` are warned when set (an empty list or object
counts as not set).

## `cdkl studio` (interactive web console)

`cdkl studio` is the interactive counterpart to the headless `invoke` /
`start-*` commands. It synthesizes the CDK app once, then serves a local
web console that lists every runnable target and lets you drive them from
the browser instead of the terminal. It is a control plane over the same
CLI runners: every action spawns the SAME `cdkl invoke` / `cdkl start-api`
/ `cdkl start-alb` / `cdkl start-service` the headless commands run as a
child process — there is no second execution path to keep in sync.

It takes no target argument (it lists them all). Run it from the CDK
project root:

```bash
cdkl studio                       # boot on the default port, open the browser
cdkl studio --studio-port 4000    # pin the port
cdkl studio --no-open             # do not auto-open the browser (CI / headless)
```

A **Session bar** under the header shows the read-only synth-time context
(`profile` / `region` / `app` — the target list was synthesized with them,
so they are fixed for the session) and lets you edit the run-time bindings
`--from-cfn-stack` and `--assume-role` — and the `--watch` mode — live: a
change applies to every subsequent invoke / serve started from the UI, no
restart needed (the CLI flags set the initial values).

The console is a three-pane layout:

- **Targets** — every synthesized target, grouped by command. Lambdas and
  AgentCore runtimes get an `[Invoke]` composer; `api` / `alb` / `ecs`
  serve targets get a `[Start]` / `[Stop]` control with a `running ● :port`
  indicator (an ECS service shows `running` with no port — it is pure
  compute with no host endpoint; only servable ECS *services* are runnable,
  not task definitions). Every AgentCore runtime is listed in two groups —
  **AgentCore Runtimes (invoke)** (the single-shot `[Invoke]` composer) and
  **AgentCore Runtimes (serve)** (the `agentcore-ws` serve kind): a `[Start]` /
  `[Stop]` control that runs `cdkl start-agentcore`, which keeps the container
  warm and serves its native protocol contract. Once running, the serve renders
  an HTTP request composer against the warm container's contract, pre-filled
  with the protocol's `POST` path (`/invocations` for HTTP / AGUI, `/mcp` for
  MCP, `/` for A2A); an HTTP / AGUI runtime ADDITIONALLY renders an interactive
  WebSocket console wired to the served `/ws` bridge — the same console a served
  API Gateway WebSocket API gets (MCP / A2A have no `/ws`, so no console). The
  dual listing (invoke once vs hold a warm session) mirrors the ECS service /
  task-definition split.
- **Workspace** — the composer for the selected target (event JSON for a
  Lambda or AgentCore invoke; start / stop for a serve). An **Options**
  section exposes the per-target run options as controls — a checkbox per
  boolean flag (e.g. ALB `--tls` / `--no-verify-auth`, an AgentCore
  runtime's `--ws` / `--sigv4`), an input per value flag (ECS
  `--max-tasks`, ALB `--bearer-token` / `--assume-host`, an AgentCore runtime's
  `--bearer-token` / `--session-id`), an add-row list for repeatable
  mappings (ALB `--lb-port`, ECS `--host-port`), and a KEY/VALUE-or-JSON
  editor for env vars (`--env-vars`). The values are passed to the spawned
  child command for that run.
- **Timeline** — a live activity feed over SSE carrying both Lambda
  invocations and captured serve requests. A started `start-api` / `start-alb`
  serve is fronted by a capture proxy, so every request to the served port
  (browser, `curl`, or app traffic alike) lands on the timeline as a
  read-only Request / Response detail with its bound logs. A log search box
  queries the session's retained log lines.

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--studio-port <port>` | `9999` | Preferred port for the studio web server; bumps to the next free port on collision. |
| `--no-open` | (auto-opens) | Do not auto-open the browser when studio starts (TTY only). |
| `--from-cfn-stack [name]` | (off) | Bind the whole studio session to a deployed CloudFormation stack — every invoke / serve started from the UI runs against the stack's real ARNs / Secret values. Bare flag auto-resolves a single-stack app; pass a name to pick the stack. Forwarded to each child command. |
| `--assume-role <arn>` | (off) | IAM role ARN to assume for every invoke / serve started from the UI; the temporary credentials are forwarded into the containers. Forwarded to each child command. |
| `--aws-emulator [url]` | (off; reads `CDK_LOCAL_AWS_EMULATOR`) | Run studio's own AWS calls (the `--from-cfn-stack` binding) and every invoke / serve started from the UI against a local AWS Emulator. studio checks the emulator's health at boot and forwards the URL to each child command. See [`--aws-emulator [url]`](#--aws-emulator-url). |
| `--ca-bundle <file>` | host `AWS_CA_BUNDLE` | PEM CA bundle mounted into every workload container. Forwarded to each child command as an absolute path. |
| `--stack <glob>` | (all) | Filter the DISPLAYED targets by stack glob (a target id is `Stack/Construct`, so `dev/*` keeps stack `dev`'s targets, `dev*` any stack starting `dev`). Repeatable, one glob per flag (a target matching ANY is shown). **Display-only — does NOT scope synth**: the whole app is still synthesized, so gate synth itself with the app's own `-c` context / a committed `cdk.context.json`. |
| `--watch` | (off) | Spawn serves started from the UI (`start-api` / `start-alb` / `start-service`) with `--watch`, so they re-synth + rolling-reload on CDK source changes. Toggleable live from the Session bar (`PATCH /api/config`), applying to the next serve. No effect on single-shot invokes (each re-synths anyway); the target list is not re-synthed (restart studio to pick up newly-added resources). |

`--from-cfn-stack`, `--assume-role`, `--aws-emulator` and `--ca-bundle` are **session-global**: they apply
to every target you run from the UI, so they sit on `cdkl studio` itself
rather than being set per-target. `cdkl studio` also accepts the shared app
/ context / region / profile flags (`--app`, `-c key=value`, `--region`,
`--profile`, etc.) — they are threaded into the synth and into every child
runner it spawns.

Booting studio itself needs no Docker (it only synthesizes the app and
serves the UI); Docker is required the moment you invoke or serve a target
through it, because that spawns the real RIE / ECS containers.

### `cdkl studio` exit codes

- `1` — startup failure (synthesis error, port bind failure) OR uncaught
  exception.
- `130` — stopped by SIGINT (`^C`).
- `143` — stopped by SIGTERM. Both are the shell convention (128 + the signal
  number) and follow the same graceful shutdown; a clean stop is not `0`.
