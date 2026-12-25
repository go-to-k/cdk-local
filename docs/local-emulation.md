# Local execution

`cdkl *` runs AWS workloads on the developer's machine via Docker — no
AWS deploy, no `template.yaml` to maintain, no `cdk synth | sam ...`
round-trip. Reuses cdk-local's synthesis / asset / construct-path
plumbing directly.

## Scope

cdk-local runs your **application compute** (Lambda functions, API
Gateway endpoints, ECS tasks/services) locally in Docker, using your
CDK app as the source of truth. It does NOT emulate AWS managed
services (DynamoDB, S3, Secrets Manager, SNS, SQS, EventBridge, etc.) —
your handler code calls those over the public AWS APIs using your IAM
credentials.

## Subcommands

| Subcommand | Emulates | Backed by |
| --- | --- | --- |
| `cdkl invoke <target>` | One-shot Lambda invoke | AWS Lambda Runtime Interface Emulator (RIE) container |
| `cdkl start-api` | Long-running HTTP server — API Gateway (REST v1 / HTTP API / WebSocket) + Lambda Function URL | RIE container pool + `node:http` listener (one server per discovered API) |
| `cdkl run-task <target>` | ECS `RunTask` for one task | docker network + ECS metadata sidecar (`amazon/amazon-ecs-local-container-endpoints`) |
| `cdkl start-service <target>` | Long-running ECS `Service` emulator | `run-task` machinery per replica + one shared docker network per run + restart-on-exit watcher |

## Requirements

All `cdkl *` commands require Docker on the developer's machine. The
first run pulls the relevant base image (~600MB for the language-specific
Lambda images, ~50MB for `provided.*`, plus the ECS metadata sidecar
for `run-task`). Subsequent runs reuse the cached image; pass
`--no-pull` to skip the `docker pull` round-trip altogether (per-command
`--no-pull` semantics may differ — see each section below).

### finch on macOS and Windows

`CDK_DOCKER` swaps the container client binary (default `docker`). cdk-local
passes secret values — decrypted `SecureString` env values, resolved
CloudFormation dynamic references (`{{resolve:...}}`), ECS `Secrets`, and
the AWS credentials it hands a container or the ECS metadata sidecar — as a
value-less `-e KEY` flag, with the value in the client's environment, so the
plaintext does not appear on the container client's command line.

Because the value goes into the client's own environment, a secret whose
NAME is a variable the client, the dynamic loader or a helper the client runs
reads is not forwarded at all. Examples are `PATH`, `HOME`, `DOCKER_HOST`,
`DOCKER_CONFIG`, `NODE_OPTIONS`, `HTTPS_PROXY`, and the `LD_*`, `DYLD_*` and
`AWS_ENDPOINT_URL_*` families; names are matched case-insensitively. A name
that is empty or contains `=` is not forwarded either. The container starts
without that variable, and a warning names it, never its value. Rename the
secret if the container needs it. A plain (non-secret) env var of the same
name is unaffected, because it is passed as `-e KEY=VALUE` and never touches
the client's environment.

finch on macOS and Windows runs containers inside a Lima VM, and that does not
hold there. finch resolves each value-less `-e KEY` itself and rewrites it as
`-e KEY=<value>` on the command line of the `limactl` process it starts, where
other local processes can read it. finch also puts `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` from its own environment there,
on every command. So when `CDK_DOCKER` names finch on macOS or Windows:

- **A container with a secret is refused** before it starts: a Lambda or
  AgentCore container with a decrypted `SecureString` env value, a resolved
  dynamic reference, or a value `--from-cfn-stack` recovered from the deployed
  function's environment whose template value may be a secret (a dynamic
  reference, `Fn::ImportValue` / `Fn::GetStackOutput`, a `NoEcho` parameter
  `Ref`, or a secret-capable `Fn::GetAtt` such as an access key secret or a
  custom-resource attribute), and an ECS task (`run-task`, and each replica of
  `start-service` / `start-alb`) with a `Secrets` entry, a decrypted
  `SecureString` env value, or a dynamic-reference env value. `run-task` refuses
  before any image is pulled, any secret is fetched or its task network is
  created. `start-service` / `start-alb` check each service when its first
  replica boots: the shared network and metadata sidecar already exist then,
  and with several targets the services booted before the refused one are
  already running. The run then exits and tears everything down. The error
  names the secrets, never their values. Use a client that keeps the value off
  the command line (for example the default `docker`, by unsetting
  `CDK_DOCKER`), or set `CDKL_ALLOW_SECRETS_ON_ARGV=1` (or `true`) to accept
  the exposure while it stays set; the warning below then names each forwarded
  secret.
- **The AWS credentials cdk-local hands a container** (and the metadata
  sidecar) are still forwarded, with a warning naming the variables but not
  their values. Forwarding them is what puts them on that command line, which
  matters most for credentials that are not in cdk-local's own environment:
  `--assume-role` session credentials and credentials resolved from
  `--profile` (including SSO). They are warned about rather than refused so
  that finch stays usable for containers that need AWS access. To keep them off
  the command line, use a client other than finch on macOS or Windows.
- **The AWS credentials in cdk-local's own environment** — your shell's, or
  the role `--role-arn` assumed — reach that command line on every finch
  command, including pulls, builds and network setup. finch does that by
  itself, and on Windows with its `ecr-login` credential helper configured it
  also adds the credentials `aws configure export-credentials` returns.
  cdk-local does not refuse or warn about either.

finch is recognised by the file name `CDK_DOCKER` resolves to: `finch`, or
`finch.exe`, in any case. A wrapper script or a symlink under another name is
not recognised. finch on Linux passes the flags to nerdctl unchanged and is not
affected. A host that embeds cdk-local reads the opt-in under its own
environment prefix (`<envPrefix>_ALLOW_SECRETS_ON_ARGV`, see
[library mode](library-mode.md)).

## Common flags

Shared across all subcommands:

- `-a, --app <cmd-or-dir>` — CDK app command or pre-synthesized
  `cdk.out` directory. Defaults to synth-every-time; pass `-a cdk.out`
  to iterate faster.
- `--env-vars <file>` — SAM-compatible JSON override:
  `{"LogicalId":{"KEY":"VALUE"}, "Parameters":{...}}`. `null` clears a
  key. `${NAME}` in a value is replaced with cdk-local's own environment
  variable `NAME` (unset is an error; `$${NAME}` is the literal `${NAME}`).
  Top-level keys accept the **CFn logical ID** (exact match) OR
  the **CDK construct path** from `Metadata['aws:cdk:path']`
  (prefix-matched, so `MyStack/Fn` also catches
  `MyStack/Fn/Resource`); for ECS containers the key is the
  `ContainerDefinitions[].Name`. `Parameters` is reserved and applied
  first to every target; a per-target key wins.
- `--no-pull` — Skip `docker pull` (per-command semantics differ;
  consult each section).
- `--from-cfn-stack [cfn-stack-name]` — Bind the local run to a
  deployed CloudFormation stack: cdk-local calls
  `cloudformation:DescribeStacks` / `ListStackResources` /
  `ListExports` and substitutes the deployed physical IDs / exports /
  outputs into the local container's env vars / secrets / image URIs.
  See the per-command sections below.
- `--stack-region <region>` — Region used when constructing the
  CloudFormation client for `--from-cfn-stack`.
- `--container-host <ip>` — Bind IP for published ports (default
  `127.0.0.1`). Must be a numeric IP; Docker rejects hostnames in
  `-p <ip>:<port>:<port>`.
- `--aws-emulator [url]` / `--ca-bundle <file>` — Run against a local
  AWS Emulator / mount a CA bundle into every workload container.
  See [AWS endpoints, CA bundles and credentials inside containers](#aws-endpoints-ca-bundles-and-credentials-inside-containers).

## AWS endpoints, CA bundles and credentials inside containers

Every command that starts a workload container (`invoke`, `start-api`,
`run-task`, `start-service`, `start-alb`, `start-web-function`,
`start-microvm`, `start-cloudfront`, `invoke-agentcore`,
`start-agentcore`) applies the same rules to it. `cdkl studio` takes the
same two flags and forwards them to every command it starts:

- **Endpoint overrides are forwarded.** `AWS_ENDPOINT_URL`, every
  `AWS_ENDPOINT_URL_<SERVICE>`, and the active profile's `endpoint_url`
  reach the container unchanged (`AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`,
  or the profile's `ignore_configured_endpoint_urls = true` when that
  variable is unset, turns this off, as it does for the host's SDK). A value the template or `--env-vars` sets for the same
  key wins. A loopback endpoint (`127.0.0.1`, `localhost`, `::1`) keeps its
  URL: cdk-local starts a small forwarder container in the workload's
  network namespace that listens on `127.0.0.1:<port>` there and forwards to
  the host, so a certificate issued for `127.0.0.1` still verifies and S3
  keeps path-style addressing. The forwarder image is pulled (only when a
  container needs a forwarder, and never under `--no-pull`) before the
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
  at `/cdk-local-aws/ca-bundle.pem` (with the public root CAs appended).
  For `--ca-bundle` (and under `--aws-emulator`), `AWS_CA_BUNDLE`,
  `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` point at
  it. A bundle that only the host's `AWS_CA_BUNDLE` or profile names sets
  `AWS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS` only: on the host it governs
  AWS calls alone, and `REQUESTS_CA_BUNDLE` / `SSL_CERT_FILE` would replace
  a handler's trust store for every other HTTPS host. The JVM reads none of these, so a Java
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
  assumed task role is served by the metadata sidecar. When the chain finds nothing, it
  is asked again after a minute, so an SSO login during a long `--watch`
  session reaches containers started after it.
- **`AWS_DEFAULT_REGION` follows `AWS_REGION`**, as on Lambda and ECS, so
  boto3 finds the region.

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
  resource is dropped (one warning per variable, as without the flag), and
  one hint follows them: pass `--from-cfn-stack` (a stack deployed into the
  emulator with `cdk deploy`), a host CLI's `--from-state` (a stack deployed
  into the emulator with that host's own deploy), or set the values with
  `--env-vars`.
- Containers get `AWS_ENDPOINT_URL=<url>`, `AWS_EC2_METADATA_DISABLED=true`,
  `AWS_DISABLE_HOST_PREFIX_INJECTION=true` and
  `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=false`, and only the emulator's
  credentials: the keys in `~/.aws/emulator/<port>/emulator_credentials`,
  or fixed placeholder keys when that file is missing but the emulator is
  healthy (it runs with `--auth off`; cdk-local says so in one line). Host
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
  the emulator's answers then keep their real-shaped queue URLs, and the AWS
  SDK for JavaScript v3's next call to one is refused inside the container
  (next item); pass `useQueueUrlAsEndpoint: false` to its `SQSClient` there.
- **Queue URLs outside the emulator's answers stay local or fail closed**
  (go-to-k/cdk-local#947). A container env value that is exactly a real SQS
  queue URL (from a host's `--from-state`, `--from-cfn-stack` or
  `--env-vars`) is rewritten to the same queue on the container's SQS
  endpoint (the sidecar, else the emulator), so a `SendMessage` to
  `process.env.QUEUE_URL` lands in the emulator. Any other real queue URL (one
  read at run time from SSM Parameter Store, Secrets Manager or a file, or one
  inside a larger value such as a JSON document) cannot leave the machine:
  the container's `/etc/hosts` maps the real SQS host names
  (`sqs.<region>.amazonaws.com`, `<region>.queue.amazonaws.com` and
  `queue.amazonaws.com`, `amazonaws.com.cn` in China, for every Region
  of the `aws`, `aws-cn` and `aws-us-gov` partitions (40, from the AWS SDK's
  partition data) plus the container's own and any a queue URL in its env
  names) to `127.0.0.1`, so the SDK's connection is refused before a signed
  request is sent. Not covered: the FIPS and dual-stack hosts
  (`sqs-fips.<region>.amazonaws.com`, `sqs.<region>.api.aws`), which AWS
  does not return as queue URLs, the AWS European Sovereign Cloud
  (`amazonaws.eu`), a client given an explicit real `endpoint` in code, and
  a literal real `AWS_ENDPOINT_URL_SQS` in the container's env (a literal
  endpoint is passed through as-is, so SQS then goes to real AWS by your own
  choice). A container whose SQS is excepted to real AWS (mixed
  mode, `"real-aws"`) gets neither: its queue URLs reach real SQS.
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

### Mixed mode: everything in AWS Emulator, chosen services in real AWS

`--aws-emulator` makes the emulator the target for everything; `"real-aws"`
carves out exceptions. Set a standard `AWS_ENDPOINT_URL_<SERVICE>` variable
to the value `"real-aws"` in the `--env-vars` file for each service that must
reach real AWS. Under `Parameters` it applies to every workload; under a
resource's section (logical ID, CDK path, or an ECS container name) to that
workload only:

```json
{
  "Parameters": {
    "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws"
  },
  "MyStack/AgentHandler": {
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME": "real-aws"
  }
}
```

**With `--from-cfn-stack` (or a host's `--from-state`), deploy the stack
TWICE, under the same stack name and CDK context:** into AWS Emulator, and to
real AWS. Names of the `"real-aws"` services resolve from the real copy, every
other name from the emulator's:

```bash
# 1. The emulator copy (every service but the exceptions reads it), for example
#    with cdk deploy pointed at the emulator's endpoint, keys and CA.
AWS_ENDPOINT_URL=https://127.0.0.1:9297 AWS_CA_BUNDLE=~/.aws/emulator/9297/ca.pem \
  AWS_SHARED_CREDENTIALS_FILE=~/.aws/emulator/9297/emulator_credentials \
  cdk deploy MyStack -c stage=dev
# 2. The real copy (the "real-aws" services read it): your usual deploy.
cdk deploy MyStack -c stage=dev
# 3. Run.
cdkl invoke MyStack/AgentHandler --aws-emulator --env-vars env.json --from-cfn-stack -c stage=dev
```

With a host CLI's `--from-state`, deploy with that host's own deploy, once
with its `--aws-emulator` and once without it (for cdkd: `cdkd deploy
--aws-emulator` and `cdkd deploy`). Without the real copy, the names of the
`"real-aws"` services cannot be resolved: they keep the emulator's names, and
one warning names the stack and the services. Without the emulator copy, only
the excepted resources resolve, and a warning names every other one.

Every service goes to the emulator except Secrets Manager (for every
workload) and Bedrock Runtime (for `MyStack/AgentHandler` only). A service you
forget to list stays on the emulator, so a missing entry fails closed: the
call reaches the emulator, never a shared real environment. For SQS, whose
queue URL names the host the AWS SDK for JavaScript v3 sends to, a queue URL
in the container's env is rewritten to the emulator's and every other real
SQS host is unreachable from the container (see "Queue URLs outside the
emulator's answers" above). That holds for an
SDK that reads `AWS_ENDPOINT_URL` (the AWS SDK for JavaScript v3, boto3, Go v2,
Java 2.x); an older SDK that does not (JavaScript v2, Go v1, Java 1.x) would
send its calls to real AWS with the real identity, so keep such a workload out
of mixed mode. cdk-local sets `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=false` in every
`--aws-emulator` container for the same reason.

Two setups this is made for:

- **AI agents.** Sessions and state live in an emulated DynamoDB while
  Bedrock stays real, because the emulator cannot run real models. Except
  `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` and run the agent with
  `cdkl invoke-agentcore` or `cdkl start-agentcore`.
- **Read real, write safe.** The handler reads real Secrets Manager values,
  while its DynamoDB, SQS, S3 and every other write lands in the emulator, so
  a test run never touches production data.

**Why a local runner.** AWS Emulator runs a deployed function inside its own
runtime, where every SDK call goes to the emulator. Only the process that
owns the workload's container environment can choose an endpoint per
service and per workload, and cdk-local is that process.

**Breaking change (go-to-k/cdk-local#908).** Mixed mode used to work the other
way round: `"aws-emulator"` sent ONE service to the emulator and every other
service to real AWS, so a forgotten entry sent writes to real AWS. That
value is now refused, with or without `--aws-emulator`, by a message naming
the new form. To migrate, delete every `"aws-emulator"` entry and mark the
services that must stay real instead:

```json
// Before: DynamoDB and SQS in the emulator, everything else real.
{ "Parameters": { "AWS_ENDPOINT_URL_DYNAMODB": "aws-emulator", "AWS_ENDPOINT_URL_SQS": "aws-emulator" } }
// After: everything in the emulator, the services that must stay real listed.
{ "Parameters": { "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME": "real-aws" } }
```

The values of an `AWS_ENDPOINT_URL*` variable in `--env-vars`:

| Value | Without `--aws-emulator` | With `--aws-emulator` |
| --- | --- | --- |
| `"real-aws"` on `AWS_ENDPOINT_URL_<SERVICE>` | Accepted and dropped: the service uses its normal real endpoint | That service goes to real AWS (an exception) |
| `"real-aws"` on the bare `AWS_ENDPOINT_URL` | Accepted and dropped | Refused: that is running without `--aws-emulator`. Remove the flag, or mark only the services that must reach real AWS |
| A literal URL (`"https://..."`) | Passed through as it is | Passed through as it is, never re-signed. It is signed with whatever identity the container holds: the emulator's keys with no `"real-aws"` entry, your REAL identity once the container keeps one, so a real-key signature then reaches that URL |
| `"aws-emulator"` (the old form) | Refused, with the migration | Refused, with the migration |

Variables that are not endpoints (`TABLE_NAME`, ...) are unchanged:
free-form, and they override resolved values. So one `env.json` works with and
without `--aws-emulator`: without the flag every `"real-aws"` entry is a no-op
and everything is real AWS anyway.

The rules:

- **An exception must be a variable the AWS SDKs read**: the suffix is the
  service's SDK endpoint id, its `serviceId` uppercased with spaces as
  underscores (`AWS_ENDPOINT_URL_SECRETS_MANAGER`, not
  `AWS_ENDPOINT_URL_SECRETSMANAGER`; `AWS_ENDPOINT_URL_SFN` for Step
  Functions). Under `--aws-emulator` a misspelled one is refused (the SDKs
  would never read it, so the service would quietly stay on the emulator),
  and the error names the right spelling when one matches.
- **The value is exactly `"real-aws"`**, lowercase (surrounding spaces are
  ignored). Another case (`"REAL-AWS"`) is refused with or without
  `--aws-emulator`, naming the spelling, since the SDKs would otherwise read
  it as an endpoint URL; so is any case of the old `"aws-emulator"`. Under
  `--aws-emulator`, any other value on an endpoint variable that is not an
  `http(s)` URL, or has spaces around it, is refused too (an empty string is
  left alone).
- **The startup line names where each exception is marked.** A command that
  serves several workloads prints each excepted service with the sections
  that mark it (`DYNAMODB under Parameters (every workload); S3 under
  MyStack/PyFn`). `invoke` and `invoke-agentcore`, which run one workload,
  print that workload's exceptions only, once the target is resolved.
- **Each exception gets its real regional endpoint.** cdk-local writes
  `https://<endpoint prefix>.<region>.amazonaws.com` into that service's own
  variable (`https://secretsmanager.us-east-1.amazonaws.com`; the China
  regions use `amazonaws.com.cn`), with the region from the container's
  `AWS_REGION`. The AWS SDKs prefer a service-specific
  `AWS_ENDPOINT_URL_<SERVICE>` over the global `AWS_ENDPOINT_URL` (the AWS SDKs
  and Tools reference guide, "Service-specific endpoints": the AWS SDK for
  JavaScript v3, boto3 / botocore, the AWS SDK for Go v2 and the AWS SDK for
  Java 2.x all read both, the specific one first), so the exception
  bypasses the sidecar. S3 gets its regional endpoint, where the SDKs address
  buckets virtual-hosted style as they do by default. A service served by ONE
  global endpoint (IAM, Route 53, CloudFront, Organizations, ...) can be
  excepted only from its signing region (`us-east-1` for most): an SDK signs a
  request to an explicit endpoint for the workload's own region, which the
  global endpoint refuses, so cdk-local stops with that explanation instead.
  For any other endpoint, set the variable to its literal URL.
- **Credentials.** With no `"real-aws"` entry, `--aws-emulator` is unchanged:
  emulator keys only, never your real credentials. With at least one entry,
  a container whose own env keeps an exception gets your real identity, as
  without `--aws-emulator` (the default chain, `--profile` or
  `--assume-role`), because its excepted services need it; a container whose
  env keeps none still gets the emulator's keys only, and no `--profile`
  credentials file or ECS task-role endpoint either. An ECS metadata endpoint
  (`169.254.170.2`, which every container of a task reaches) serves only the
  emulator's keys in mixed mode; an assumed task role reaches only the
  containers that keep an exception, as env keys. Every `--aws-emulator`
  container gets `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=false`, so a setting
  baked into the image cannot make its SDK skip the endpoints. Your shell's
  `AWS_ENDPOINT_URL*` values are not forwarded in mixed mode, so no host
  variable can take a service around the emulator.
- **Every other request is signed again.** The container's global
  `AWS_ENDPOINT_URL` is `https://127.0.0.1:47297`, a re-signing sidecar
  inside the workload's network namespace. The container's SDK signs every
  request with your real keys, and the emulator rejects keys it never
  issued, so the sidecar drops the incoming signature and session token,
  signs the request again with the emulator's keys (from
  `emulator_credentials`, or the placeholder keys under `--auth off`), keeps
  the service and region of the original credential scope, and forwards it to
  the emulator over TLS verified against the emulator's CA. The emulator keeps
  its signature checking (no `-a off`), and no signature made with real keys
  reaches it. It handles every protocol the SDKs speak: query (SQS, SNS),
  JSON (DynamoDB, the `X-Amz-Target` header is signed again), REST-JSON /
  REST-XML (Lambda, API Gateway, S3 path style, which the SDKs use for an IP
  endpoint), and SigV4a. The excepted services' traffic never passes through
  it. It logs no header, body or key. It also rewrites the SQS queue URLs in
  the emulator's answers to its own address, as in full emulator mode, so the
  AWS SDK for JavaScript v3 does not follow them to real SQS with your real
  keys. When SQS is not excepted, a queue URL in the container's env is
  rewritten to the sidecar and every other real SQS host is unreachable from
  the container, as in full emulator mode.
- **TLS stays verified on both legs** (with an `https` emulator URL; an
  `http` one is forwarded as plain HTTP). The sidecar's certificate for
  `127.0.0.1` comes from a CA made for each run. The containers' CA bundle
  (`AWS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`,
  `SSL_CERT_FILE`) trusts that CA, the emulator's `ca.pem` and any
  `--ca-bundle` / `AWS_CA_BUNDLE`, plus the public roots, so the real
  endpoints still verify. The run's CA is name-constrained to `127.0.0.1`,
  `::1` and `localhost`, and its private key is discarded once it has signed
  the sidecar's certificate. A template or `--env-vars` value for one of those
  variables wins, as everywhere, and then has to trust the run's CA itself.
  The sidecar's key and the emulator's keys sit in a `0600` file in a private
  temp directory, mounted read-only into the sidecar and removed when the
  command ends (a later run removes one that a killed run left behind, after
  three hours). Under `run-task --detach` the directory stays for the
  containers and no later run removes it: remove it after them (the command
  prints its path). The sidecar listens on the workload's loopback only. A JVM
  reads none of these variables, and the emulator's `truststore.p12` does not
  hold the run's CA, so a Java handler needs its own trust store that trusts
  both. Mixed mode sets no `JAVA_TOOL_OPTIONS`, because that trust store would
  replace the JVM's default one and cut the handler off from real AWS.
- **S3 streaming uploads are supported, up to 100 MiB per request.** SDK
  streaming uploads (`aws-chunked`: `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`,
  `STREAMING-UNSIGNED-PAYLOAD-TRAILER` and their variants, which boto3 and
  the AWS SDK for JavaScript use for `PutObject`) are decoded and re-signed
  as an ordinary request, with the trailing checksum moved into a header. A
  signature covers the body's hash, so the sidecar holds each body in
  memory, and caps it at 100 MiB (about 200 MiB across concurrent requests;
  past that a request gets 503 `SlowDown` and the SDK retries it). That is where AWS recommends multipart
  upload, and every SDK's managed uploader (boto3 `upload_file`,
  `@aws-sdk/lib-storage`, the Java transfer manager) switches to multipart
  parts far smaller than that. Past the cap, the request fails with HTTP
  413 (`EntityTooLarge`) and a message that names the cap. A presigned URL
  that the handler fetches itself is re-signed too.
- **cdk-local's own calls follow the same routes.** A value cdk-local reads
  for a workload before it starts takes THAT workload's route for its
  service: the exceptions its own env ends up with (`Parameters` plus its own
  sections; a `null` or a literal URL in its section takes a `Parameters`
  exception away, as it does in the env). That covers a
  `{{resolve:secretsmanager:...}}` / `{{resolve:ssm:...}}` /
  `{{resolve:ssm-secure:...}}` reference in a function's, an AgentCore
  runtime's or an ECS container's environment (a cross-stack value's
  included), and an ECS container's `Secrets` (`ValueFrom`). With
  `AWS_ENDPOINT_URL_SECRETS_MANAGER` excepted for a workload, its secret comes
  from real AWS with your real credentials; a workload without that exception
  reads the same reference from the emulator (called from the host with the
  emulator's keys and CA, no sidecar). A call that serves no single workload
  follows the `Parameters` exceptions alone: an HTTP API's direct service
  integration (SQS, SNS, EventBridge, Kinesis, Step Functions, SSM), which
  API Gateway makes, not a function, and `start-cloudfront`'s S3 origins and
  KeyValueStores. The `${AWS::AccountId}` lookup follows STS: the emulator's
  account unless `Parameters` excepts STS. The deployed artifacts follow the
  same rule, by the workload they belong to: the ECR image token (and so the
  `docker pull`) by `AWS_ENDPOINT_URL_ECR`, an AgentCore `fromS3` code bundle
  by `AWS_ENDPOINT_URL_S3`, a literal layer ARN by `AWS_ENDPOINT_URL_LAMBDA`.
  On either route, a value named by its ARN (an ECS container's `Secrets`
  `ValueFrom`, a `{{resolve:...}}` reference to a full ARN) is read in the
  ARN's region, as ECS reads a task secret, not in your default region; a
  `{{resolve:...}}` reference by name is read in the region of the stack that
  holds it.
  Unmarked, they come from the emulator, where the stack was deployed; marked,
  from real AWS with your real identity (`--ecr-role-arn` /
  `--layer-role-arn` apply there as without `--aws-emulator`). An ECR image
  is the exception to "unmarked comes from the emulator": its URI always
  names the real registry host and AWS Emulator serves no registry Docker can
  pull from, so an unmarked ECR pull is refused (a cached image still runs
  with `--no-pull`). See [Running
  an image that only exists in real ECR](#running-an-image-that-only-exists-in-real-ecr). The STS calls
  that establish your real identity (`--assume-role`, `--role-arn`,
  `--ecr-role-arn`, `--profile`) stay on real AWS: they write nothing, and
  the excepted services need that identity.
- **Names resolve per service.** With `--from-cfn-stack`, a resource of an
  excepted service (for `SECRETS_MANAGER`, every `AWS::SecretsManager::*`)
  resolves from the stack deployed to real AWS, and everything else from the
  emulator's. A workload with no exception of its own reads only the
  emulator. `--env-vars` values still win. An output or deployed-function
  value that equals the emulator's physical ID of an excepted resource takes
  the real ID; an ARN or URL that merely contains it is left as it is, so
  name those in `--env-vars`. `cdkl invoke` (and a Lambda behind
  `start-cloudfront` or `start-alb`), `invoke-agentcore` and `start-agentcore`
  resolve names for their one function or runtime, by its own exceptions.
  Commands that serve several workloads (`start-api`, `run-task`,
  `start-service`, `start-alb`'s ECS targets, and `studio`, which runs them)
  do the same per function or container; an `AWS::SSM::Parameter::Value<...>`
  template parameter follows the SSM route. The container image of an ECS
  task follows `Parameters` alone. A bare `--assume-role` does not read the
  role from the state record unless `Parameters` excepts IAM
  (`AWS_ENDPOINT_URL_IAM`): the role is assumed in real AWS, and the record's
  roles are otherwise the emulator's. `invoke` and `invoke-agentcore` then
  look the deployed role up in real AWS, under the real counterpart of the
  emulator's function or runtime; when that lookup fails, and for
  `start-api`, `run-task` and `start-service`, cdk-local warns: pass
  `--assume-role <arn>`. `start-cloudfront` finds a
  KeyValueStore through CloudFront and reads its keys through CloudFront
  KeyValueStore, so except both or neither.
- **Running an image that only exists in real ECR.**
  <a id="running-an-image-that-only-exists-in-real-ecr"></a>
  Except ECR for the workload that runs it, and give the image a URI that
  names the real registry:

  ```json
  { "web": { "AWS_ENDPOINT_URL_ECR": "real-aws" } }
  ```

  ```bash
  cdkl run-task MyStack/Task --aws-emulator --env-vars env.json
  ```

  The ECR authorization token then comes from real ECR, signed by your real
  identity (the default chain, `--profile`, or `--ecr-role-arn` for another
  account), and `docker pull` reads the real registry; every other service of
  the task stays on the emulator. The spelling is the SDK's endpoint id for
  ECR, `AWS_ENDPOINT_URL_ECR` (`AWS_ENDPOINT_URL_ECR_API` or
  `AWS_ENDPOINT_URL_ECRAPI` is refused). The URI must be the real one: a
  literal URI (`ContainerImage.fromRegistry('123456789012.dkr.ecr.us-east-1.amazonaws.com/app:v1')`,
  or a repository imported with an explicit account) is used as written,
  while a URI built from `${AWS::AccountId}` or a same-stack repository can
  resolve to the emulator's account, which real ECR does not hold, so write
  that one in literally. Without the exception the pull is refused before
  any request leaves the machine, since it could only reach real ECR.

  Unless ECR is excepted for the workload, every `docker pull` and
  `docker build` cdk-local runs under `--aws-emulator` also uses a per-run
  Docker client config with no credential for any ECR host (the host's
  `auths`, `credHelpers` and `credsStore` entries for ECR hosts, and those in
  `DOCKER_AUTH_CONFIG`, are left out, and so are those for `public.ecr.aws`,
  which pulls anonymously;
  every other registry keeps its login (except one held only in the
  credential store with no `auths` entry, such as a Docker Desktop sign-in,
  which then pulls anonymously), and the context, CLI plugins and
  buildx builder are linked from yours). So a Dockerfile `FROM` in real ECR is
  not answered by a credential helper such as `docker-credential-ecr-login`
  with your real identity: except ECR for that workload to build it. A
  container Lambda, AgentCore container or ECS task asset build follows its
  own workload's exceptions; an `--image-override`, AgentCore code-asset or
  MicroVM build follows `Parameters`. The
  config is written under the OS temp directory and removed on exit; a
  later run removes one a killed run left behind. A container whose image is
  in ECR is started with `--pull never` (with or without `--aws-emulator`):
  the image was already pulled or found in the cache, so Docker never pulls
  it again on its own. podman is pointed at the same file (`REGISTRY_AUTH_FILE`); a credential
  helper in podman's `registries.conf` or finch's `creds_helpers` is not
  covered.
- **Host-prefixed operations.** Mixed mode sets
  `AWS_DISABLE_HOST_PREFIX_INJECTION=true`, as `--aws-emulator` alone does,
  because the sidecar listens on an IP address that cannot take a host
  prefix. The variable applies to the excepted services too, so an excepted
  operation with a host prefix (such as Step Functions'
  `StartSyncExecution`) is sent without it.
- Port `47297` is reserved for the sidecar inside every workload of a
  mixed-mode run (and of a full emulator run that uses the SQS sidecar), and
  a host-network workload cannot run in mixed mode.
  `cdkl studio` passes `--env-vars` and `--aws-emulator` to the commands it
  starts, but studio's own `--from-cfn-stack` reads still follow plain
  `--aws-emulator`.

## `invoke` (run Lambda functions locally)

`cdkl invoke <target>` runs a Lambda function from a CDK app on the
developer's machine, inside a Docker container that bundles the AWS
Lambda Runtime Interface Emulator (RIE). Modeled on `sam local invoke`
but reusing cdk-local's synthesis / asset / construct-path plumbing.

**Requires Docker.** The first invocation pulls the Lambda base image
(`public.ecr.aws/lambda/nodejs:<version>`,
`public.ecr.aws/lambda/python:<version>`,
`public.ecr.aws/lambda/ruby:<version>`,
`public.ecr.aws/lambda/java:<version>`,
`public.ecr.aws/lambda/dotnet:<version>`, or
`public.ecr.aws/lambda/provided:<al2|al2023>` — ~600MB for the
language-specific images, ~50MB for the OS-only `provided.*`);
subsequent invocations reuse the cached image. Pass `--no-pull` to
skip the `docker pull` round-trip altogether. Supported runtimes:
`nodejs18.x` / `nodejs20.x` / `nodejs22.x` / `nodejs24.x` /
`python3.11` / `python3.12` / `python3.13` / `python3.14` /
`ruby3.2` / `ruby3.3` / `java8.al2` / `java11` / `java17` / `java21` /
`dotnet6` / `dotnet8` / `provided.al2` / `provided.al2023`. The
deprecated `go1.x` runtime is rejected with a migration pointer to
`provided.al2023`. Java, .NET, and `provided.*` are **asset-backed
only** — inline `Code.ZipFile` is rejected with a routing message
("use `lambda.Code.fromAsset(...)`") because the Handler shape names
a compiled artifact (`package.Class::method` for Java's JVM class;
`Assembly::Namespace.Class::Method` for .NET's CLR assembly; an
arbitrary `bootstrap` binary for `provided.*`).

**Container Lambdas** — `lambda.DockerImageFunction(...)` /
`Code.ImageUri` is supported in addition to ZIP Lambdas. cdk-local
reads the function's local `Dockerfile` from `cdk.out` (via the asset
manifest keyed off the `:<hash>` suffix on `Code.ImageUri`) and runs
`docker build` locally, then `docker run` against the resulting image.
When no asset matches (typically: invoking a stack deployed elsewhere),
cdk-local falls back to `docker pull` from ECR. **Cross-account /
cross-region pull is supported**: cdk-local auto-detects cross-account
from `sts:GetCallerIdentity`, builds the ECR client for the URI's
region, and (when `--ecr-role-arn <arn>` is passed) issues
`sts:AssumeRole` to pick up permissions in the target account. Without
`--ecr-role-arn`, cdk-local falls through to the caller's credentials —
works when the target ECR repository's resource policy grants the
caller directly (AWS surfaces `AccessDenied` if missing, with a hint at
the flag). `Architectures: [x86_64]` (default) and `[arm64]` are
honored via `--platform linux/amd64` / `linux/arm64` on both the build
and the run.

### Target resolution

The positional `<target>` accepts two forms:

- **CDK display path** — `MyStack/MyApi/Handler`. Matches via the same
  prefix rule cdk-local uses elsewhere: an L2 path resolves to the
  synthesized L1 child (`MyStack/MyApi/Handler/Resource`).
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
| `--env-vars <file>` | — | JSON env-var overrides, SAM-compatible shape: `{"LogicalId":{"KEY":"VALUE"}}` plus an optional top-level `"Parameters"` block applied to every invoke. `null` clears a key. `${NAME}` in a value reads cdk-local's own environment variable `NAME` (unset is an error; `$${NAME}` is the literal text). |
| `--no-pull` | off | Skip `docker pull`. Semantics differ by code path: **ZIP Lambdas** — skip pulling the public Lambda base image. **Container Lambdas, local-build path** — no-op for the image itself (docker build's default does not refresh the FROM cache). **Container Lambdas, ECR-pull fallback** — skip `docker pull` AND error if the image is not in the local cache (re-run without `--no-pull` or pre-pull manually). **Either kind of container Lambda** — also skip pulling the image the Runtime Interface Emulator is copied out of (see [Images without the Runtime Interface Emulator](#images-without-the-runtime-interface-emulator)). |
| `--no-build` | off | Skip `docker build` on the **Container Lambdas, local-build path** (`Code.ImageUri`). Requires the deterministic `cdkl-invoke-<hash>` tag to already be in the local docker registry from a prior `cdkl invoke` (or manual `docker build`); errors clearly when missing. **No-op for ZIP Lambdas** (no docker build runs there) AND for the **Container Lambdas, ECR-pull fallback** (use `--no-pull` to control that path). Compatible with `--no-pull`. |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before authenticating against ECR on the **Container Lambdas, ECR-pull fallback** path. Issues `sts:AssumeRole` via the CLI's resolved credentials (honoring `--profile`) and uses the resulting temp creds for `ecr:GetAuthorizationToken` + `docker pull`. Required for cross-account pulls when the caller's identity does not already have direct cross-account access. Same-account / same-region pulls do not need this flag; cross-account without the flag falls back to the caller's credentials (succeeds when an IAM resource policy on the ECR repo grants the caller directly, else AWS surfaces `AccessDenied`). No-op when `--no-pull` is set. |
| `--debug-port <port>` | off | Set `NODE_OPTIONS=--inspect-brk=0.0.0.0:<port>` and publish the port; attach a Node debugger to step through the handler. The handler waits until a debugger attaches: while this flag is set the function `Timeout` is lifted to 36000 seconds (in the container and on the host-side invoke deadline, as SAM CLI does), so a 3 s function is not reset before you attach. |
| `--container-host <host>` | `127.0.0.1` | Host to bind the RIE port to. |
| `--assume-role [arn]` | off | STS-assume the deployed function's execution role and forward the resulting temp credentials to the container, so the handler runs under the deployed role's narrow permissions instead of the developer's typically-admin shell credentials. Three forms: (1) `--assume-role <arn>` assumes the explicit ARN (precedence wins); (2) `--assume-role` (bare) auto-resolves the function's `Properties.Role` from the bound CloudFormation stack (requires `--from-cfn-stack`); (3) `--no-assume-role` explicitly opts out (forces dev creds even with `--from-cfn-stack`). Off by default — when omitted, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` are passed through unchanged (SAM-compatible default; the region follows the container `AWS_REGION` order below), and with none in the environment the host's default credential chain fills them. STS failures degrade to a warn + dev-creds fallback. |
| `-a, --app <cmd-or-dir>` | — | CDK app command or pre-synthesized `cdk.out` directory. Default: synth every time. Pass `-a cdk.out` to skip synthesis when iterating. |
| `--output <dir>` | `cdk.out` | Output directory for synthesis. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack and substitute `Ref` / `Fn::ImportValue` / supported `Fn::Sub` / `Fn::Join` placeholders + AWS pseudo parameters (`${AWS::AccountId}` / `${AWS::Region}` / `${AWS::Partition}` / `${AWS::URLSuffix}` / `${AWS::StackName}`) in env vars with the deployed physical IDs / exports. Bare form uses the CDK stack name (typical case); pass an explicit value when the deployed CFn stack name differs (e.g. CDK's `stackName` prop was overridden). `Fn::GetAtt` is read from the deployed resource through Cloud Control; what that cannot answer in the Lambda's OWN env is recovered from the deployed function's resolved `Environment.Variables` via `lambda:GetFunctionConfiguration`. See [CloudFormation-driven env recovery (`--from-cfn-stack`)](#cloudformation-driven-env-recovery---from-cfn-stack) below. |
| `--stack-region <region>` | auto | Region used to construct the CloudFormation client for `--from-cfn-stack`. Defaults to `--region` > `AWS_REGION` > `AWS_DEFAULT_REGION` > the synth-derived stack region > the `--profile`'s configured region (`~/.aws/config`). |
| `--layer-role-arn <arn>` | — | Role ARN to assume before calling `lambda:GetLayerVersion` on literal-ARN layer entries. Issues `sts:AssumeRole` via the default credential chain and uses the resulting temp creds for the GetLayerVersion call only — the assumed role is NOT propagated into the Lambda container at runtime (that's what `--assume-role` is for). Use this when the layer lives in a different account than the calling identity and direct cross-account access is not granted via the layer's resource policy. |

### Environment variables

Template `Properties.Environment.Variables` entries:

- **Literal values** (string / number / boolean) are passed through as-is.
- **Intrinsic-valued entries** (`Ref` / `Fn::GetAtt` / `Fn::Sub` /
  `Fn::Join`, plus the `${AWS::AccountId}` / `${AWS::Region}` /
  `${AWS::Partition}` / `${AWS::URLSuffix}` / `${AWS::StackName}` pseudo
  parameters) need a
  bound CloudFormation stack (and a single `sts:GetCallerIdentity` for
  `${AWS::AccountId}`) to resolve. Without `--from-cfn-stack` cdk-local
  emits a warning naming the variable and **drops** it (rather than
  silently substituting garbage); pass `--from-cfn-stack` (see below)
  to recover deployed values from CloudFormation, or override
  intrinsics via `--env-vars`.

Standard Lambda runtime env vars are always set:
`AWS_LAMBDA_FUNCTION_NAME`, `AWS_LAMBDA_FUNCTION_MEMORY_SIZE`,
`AWS_LAMBDA_FUNCTION_TIMEOUT`, `AWS_LAMBDA_FUNCTION_VERSION`,
`AWS_LAMBDA_LOG_GROUP_NAME`, `AWS_LAMBDA_LOG_STREAM_NAME`. The
handler's `context.*` fields look real.

### CloudFormation-driven env recovery (`--from-cfn-stack`)

When the target stack has been deployed via `cdk deploy` (or any other
CloudFormation-based path), the function's intrinsic-valued env vars
(`Ref` / `Fn::ImportValue` / `Fn::Sub`) reference resources whose
physical IDs only exist in AWS. The default behavior is to drop those
entries with a warn — correct when there's no source of truth, but
unhelpful when CloudFormation already knows them. `--from-cfn-stack`
opts in to reading the deployed CFn stack and substituting the deployed
values before the env block reaches the container.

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

**Resolution priority** (highest priority wins):

1. `--env-vars` file function-specific entry (`{LogicalId: {KEY: VALUE}}`).
2. `--env-vars` file global `Parameters` block.
3. `--from-cfn-stack` substituted intrinsic (when the flag is set AND
   the template entry was a supported intrinsic AND substitution
   succeeded).
4. `--from-cfn-stack` deployed-env fallback (the consumer function's own
   deploy-time-resolved value, for intrinsic keys step 3 could not
   resolve — see `Fn::GetAtt` recovery below).
5. Template literal value.

**What's resolved**: `Ref: <LogicalId>` against
`ListStackResources` (paginated — every page is walked so stacks with
more than 100 resources are fully mapped), `Fn::ImportValue:
<ExportName>` against `cloudformation:ListExports` (paginated, memoized
for one substitution pass), and supported `Fn::Sub` / `Fn::Join` /
`${AWS::*}` shapes via the same substitution engine. An imported value
holding a secret of the exporting stack, or one that cannot be checked,
is passed value-less (`-e KEY`), not inline; the check reads
`ListStackResources`, `DescribeStacks` and `GetTemplate` on the exporting
stack (see [Env / Secrets substitution](#env--secrets-substitution---from-cfn-stack)).

**`Fn::GetAtt` recovery**: CFn's `ListStackResources` does NOT return
per-attribute values — it only exposes `(LogicalResourceId,
PhysicalResourceId, ResourceType)` triplets — so `Fn::GetAtt` does not
resolve against the resource map. cdk-local reads each attribute a
substituted value needs back from the deployed resource through Cloud
Control `GetResource` (one read per resource, concurrent across resources,
none when every `Fn::GetAtt` resolves), so e.g.
`QUEUE_ARN: Fn::GetAtt <Queue>.Arn` is recovered without a manual
override — in a Lambda's env, an ECS container's env / secrets / command,
an AgentCore Runtime's env, and a nested stack's parameters. The resource
is addressed by its physical ID only when that is the type's Cloud Control
identifier (`cloudformation:DescribeType`): a type with a composite
identifier, or one identified by an ARN whose physical ID is a name, is
not read. A nested stack's `Outputs.<Name>` is read with `DescribeStacks`;
a custom resource's attributes are not readable. In a Lambda's OWN env, an
attribute the read-back cannot answer falls back to the deployed function's
already-resolved `Environment.Variables` via
`lambda:GetFunctionConfiguration` (CloudFormation resolved every intrinsic
at deploy time), which also covers `Fn::Sub` / `Fn::ImportValue` /
cross-stack `Ref`. What neither answers warns and drops, naming the cause —
override via `--env-vars`. A credential attribute (`SecretAccessKey`, a
nested stack output, ...) reaches the container off the `docker run` argv,
as a decrypted `SecureString` does; a `{{resolve:...}}` reference built from
one is not resolved locally (a Lambda's env falls back to the deployed
function's value, elsewhere it is dropped with that reason). Attributes are
read once per state load, so a `--watch` reload sees changed values. Under
`--aws-emulator` with
`"real-aws"` exceptions, an attribute is read from the copy of the stack
its record came from, never from real AWS by an AWS Emulator physical ID.

IAM permissions for the read-back: `cloudformation:DescribeType`,
`cloudformation:GetResource`, plus the read permission Cloud Control needs
for the resource type (its schema's `read` handler, e.g.
`sqs:GetQueueAttributes` for an SQS queue). Without them the attribute is
dropped with the `AccessDenied` cause in the warning.

**Auto-assume execution role**: when `--from-cfn-stack` is paired with
bare `--assume-role` (no ARN argument), cdk-local reads the function's
`Properties.Role` from the deployed CFn stack, resolves the IAM Role
ARN, and STS-assumes that role automatically — no manual ARN lookup
required. Pass `--no-assume-role` to explicitly opt out even with
`--from-cfn-stack`; pass `--assume-role <arn>` to override the resolved
ARN with an explicit one. STS failures (insufficient permissions /
trust-policy mismatch) degrade to a warn + dev-creds fallback — this is
a developer-loop tool, not a security boundary.

**Pseudo parameters**: when the function's template env contains any
intrinsic value, `--from-cfn-stack` issues a single
`sts:GetCallerIdentity` (for `${AWS::AccountId}`) and derives
`partition` / `urlSuffix` from the resolved region (`--stack-region` >
`--region` > `AWS_REGION` > `AWS_DEFAULT_REGION` > the synth-derived
stack region). STS failures degrade to warn — substitution still runs
for non-`AWS::*` refs; affected `${AWS::*}` placeholders fall back to
warn + drop. Literal-only env maps skip the STS hop.

**Region handling**: the CFn client is region-bound at construction
time. When NONE of the region signals is set the CLI **throws** with a
remediation message — CFn `ListStackResources` queries a specific
region and silently picking `us-east-1` would query the wrong stack
environment.

**Multi-stack guard**: `start-api` / `start-service` route multiple
stacks in one invocation (for `start-api`, multi-stack routing is opt-in
via `--all-stacks`). Bare `--from-cfn-stack` works there because each
routed stack uses its own CDK stack name as the CFn stack name — so
`--all-stacks --from-cfn-stack` (bare) binds every routed stack to its
own deployed stack. **Explicit `--from-cfn-stack <name>` is rejected**
when more than one stack is routed (the explicit name would apply to
every routed stack and silently mismap `Ref` lookups whose logical IDs
happen to collide between siblings) — and `--all-stacks` rejects it
upfront for the same reason. Use bare `--from-cfn-stack` for multi-stack
apps, or run one cdk-local invocation per stack.

**Failure modes**: `ListStackResources` failures (stack not found,
access denied, throttling) degrade to a per-key warn + drop — the
invoke continues with literal-only env vars. `ListExports` failures
only affect `Fn::ImportValue` resolution; same-stack `Ref`
substitutions still succeed because they only need the
`ListStackResources` result.

**Out of scope** (deferred): the substitution engine resolves `Ref`,
`Fn::GetAtt`, `Fn::Sub`, `Fn::Join`, `Fn::Select` and `Fn::Split` (inside
`Fn::Select` / `Fn::Join`, a list-valued `Fn::GetAtt` too), but not
`Fn::If` / `Fn::FindInMap` / other condition or mapping intrinsics — for a
Lambda's own env the deployed-env fallback above recovers them from the
deployed function config. Intrinsics with no deployed-env counterpart are
treated as unresolved (warn + drop).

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

### Lambda Layers

Same-stack `AWS::Lambda::LayerVersion` references in `Properties.Layers`
are resolved automatically and bind-mounted at `/opt` (read-only)
inside the container. The flow:

1. `cdkl invoke` walks `Properties.Layers` left-to-right.
2. Each entry must be `{Ref: '<LayerLogicalId>'}` or
   `{Fn::GetAtt: ['<LayerLogicalId>', 'Ref']}` pointing at an
   `AWS::Lambda::LayerVersion` resource in the same stack. The layer's
   `Metadata['aws:asset:path']` is read the same way Lambda code is
   located — the layer asset is unzipped under `cdk.out/asset.<hash>/`
   ready to bind-mount.
3. cdk-local produces a single bind mount at `/opt`:
   - **Single layer**: the layer's asset dir is bind-mounted directly
     (no copy).
   - **Multiple layers**: each layer's contents are copied into a
     freshly-allocated tmpdir IN ORDER (later layers overwrite earlier
     files, and symlinks are kept verbatim — see `copyLayerTreeLastWins`);
     the merged tmpdir is then
     bind-mounted at `/opt` and removed in the cleanup path.
   - The merge mirrors AWS Lambda's actual runtime behavior: AWS
     extracts every layer ZIP into `/opt` in template order so later
     layers shadow earlier files (**"last layer wins on file
     collision"**). cdk-local cannot rely on multiple `-v ...:/opt:ro`
     entries — Docker rejects duplicate bind mounts at the same target
     path with `Error response from daemon: Duplicate mount point: /opt`.
4. The layer's directory layout (`/opt/python/...`,
   `/opt/nodejs/...`, `/opt/lib/...`, etc.) is the user's
   responsibility — cdk-local does NOT inspect the contents.

**Out of scope (v1)** — hard-errors with a clear pointer at the
offending entry:

- Literal-ARN layer entries (`arn:aws:lambda:...`) — these are external
  / pre-existing layers including cross-account / cross-region. No
  asset on disk to mount; deferred to a follow-up.
- Same-stack refs that don't point at an `AWS::Lambda::LayerVersion`
  (typo'd logical ID).
- Same-stack refs to a `LayerVersion` whose `Metadata['aws:asset:path']`
  is missing.

**Container Lambdas** (`Code.ImageUri`): the `Layers` property is
silently ignored — matches AWS behavior, since container images bake
their layers at build time and AWS rejects `Layers` on container
Lambdas at deploy time.

### Container Lambdas

`Code.ImageUri`: cdk-local extracts the asset hash from the `:<hash>`
tail of the image URI (CDK synthesizes the URI as a `Fn::Sub` whose
body ends in the asset hash) and looks the matching entry up in the
stack's asset manifest (`cdk.out/<stack>.assets.json`,
`dockerImages[<hash>]`). When the lookup hits, `cdkl invoke` calls
`docker build` against the recorded build context. When the lookup
misses AND the manifest contains exactly one Docker asset, that single
asset is used only when the URI points at that asset's own destination
repository (single-asset fallback — covers digest-pinned URIs and custom
tags on the asset repository). A URI in any other repository (a literal
`ImageUri`, `DockerImageCode.fromEcr`) never takes the fallback, so it
never runs another function's asset image. When both miss, cdk-local falls back to **ECR pull** with cross-account /
cross-region support: cdk-local builds the ECR client for the URI's
region and (when `--ecr-role-arn <arn>` is passed) issues
`sts:AssumeRole` to gain credentials in the target account before
authenticating to ECR and pulling. Without `--ecr-role-arn`, cdk-local
uses the caller's credentials directly (works when the ECR repo's
resource policy grants the caller, else AWS surfaces `AccessDenied`
with a hint at the flag).

`ImageConfig.Command` replaces the image's own `CMD` and
`ImageConfig.EntryPoint` its own `ENTRYPOINT`; a field you leave out keeps
the image's value. `ImageConfig.WorkingDirectory` becomes `--workdir`.
(When the Runtime Interface Emulator below cannot be mounted, an
`ImageConfig.EntryPoint` becomes `--entrypoint`, and docker then drops the
image's own `CMD` unless `ImageConfig.Command` is set.)

#### Images without the Runtime Interface Emulator

cdk-local invokes the function through the AWS Lambda Runtime Interface
Emulator (RIE) on port 8080. The AWS Lambda base images ship one, but an
image on any other base, such as one carrying only a Lambda runtime client,
does not. So cdk-local runs every container-image Lambda under an
RIE of its own, on `invoke`, `start-api`, and the Lambda targets of
`start-alb` and `start-cloudfront`, as `sam local` does:

- It mounts the RIE read-only at `/var/rapid/aws-lambda-rie` and makes it the
  entrypoint.
- It hands the RIE the image's `ENTRYPOINT` followed by its `CMD`, each
  replaced by its `ImageConfig` field when set, as the program to run. An AWS
  base image's `/lambda-entrypoint.sh` then starts the runtime directly.
- It leaves an image alone whose program already runs an RIE: a word of that
  `ENTRYPOINT` + `CMD` is named `aws-lambda-rie` or starts with it.

An image whose entrypoint is a script that always starts its own RIE cannot
be recognised, and its emulator then fails to bind port 8080. Start the RIE
in such a script only when `AWS_LAMBDA_RUNTIME_API` is unset, as the AWS base
images do.

The RIE comes from `public.ecr.aws/lambda/provided:al2023`. On first use per
architecture, cdk-local pulls that image and copies the binary to
`$XDG_CACHE_HOME/cdk-local/lambda-rie/` (or `~/.cache/cdk-local/lambda-rie/`).
Later runs reuse the copy; delete that directory to fetch a fresh one. Under
`--no-pull`, the copy comes from a local `provided:al2023` image only.

When cdk-local cannot get the RIE, for example offline with nothing cached,
it warns once per architecture and runs the image as built. An AWS base image still works
then.

An invoke that a server other than the RIE answers, with HTTP 404 or 405,
fails with an error instead of returning that server's body as the result.

### Docker asset build scripts (`source.executable`)

A Docker asset can name a build SCRIPT instead of a build context. The asset
manifest carries it as `source.executable`, a command line, and cdk-local runs
it on your machine and reads the image tag from its stdout. CDK CLI does the
same, so the script runs rather than being refused — an assembly you
synthesized is your own code.

cdk-local prints a warning naming the command first. It applies to every
command that builds a Docker asset: `invoke`, `start-api`, `run-task`,
`start-service`, `start-alb`, `invoke-agentcore` and `start-agentcore` — and to
`studio`, which spawns several of these as children.

The line is emitted on one line; wrapped here to fit the page:

```text
WARN: Docker asset source.executable runs a command this asset manifest chose,
on this machine: ./build-image.sh (with 2 argument(s); --verbose shows them).
cdk-local runs it, matching the CDK CLI — a pre-synthesized assembly is trusted
input. Note that this means running a local command against a pre-synthesized
assembly DOES execute code from it, which the CloudFormation template does not
show.
```

The warning names the command and how many arguments it received, not the
arguments themselves — a build script's own flags are not `docker build` flags,
so a `--password` or `--token` among them would otherwise be copied into every
log the run produces. Pass `--verbose` to see the full command line.

Each distinct command is announced **once per run**, not once per build. Two
assets whose scripts share a name are still announced separately — the asset
directory the command runs in is part of what makes it distinct.
`start-service` builds the image again for every replica and again after a
crash-loop restart, and the agentcore commands rebuild on reload; those repeats
go to `--verbose` rather than reprinting the paragraph. A second asset with a
different command line gets its own warning.

The line matters because running a local command against an assembly **does
execute code from it**, and the CloudFormation template does not show that
command. If you are pointing `--app` at a pre-synthesized assembly you did not
produce, that warning is the only place the execution appears.

### Asset-manifest paths

The asset manifest (`<stack>.assets.json`) is part of the assembly too, so the
directories it names are held to the same bound as `Metadata['aws:asset:path']`
— the app's output directory, Stage-aware — wherever cdk-local reads one:

- a container image's Docker build context, on every command that builds one
  (`invoke`, `start-api`, `run-task`, `start-service`, `start-alb`,
  `invoke-agentcore`, `start-agentcore`, and a container Lambda behind
  `start-cloudfront` or an ALB target), and the working directory of a
  `source.executable` build script;
- the directory `start-cloudfront` serves for a `BucketDeployment` source —
  and each file served from it must also resolve inside it, so a symbolic link
  in the directory pointing elsewhere is not served (with a warning). A
  directory you name with `--origin` is your own and is served as-is;
- the source tree of an AgentCore `fromCodeAsset` bundle;
- the directory a `--watch` soft reload copies into a running container.

The rules:

- A RELATIVE value that leaves the output directory — through `..`, or
  through a symbolic link — is REFUSED before anything reads it. So is a stack
  name that would carry `<stack>.assets.json` out of it. No `cdk synth` writes
  either.
- An ABSOLUTE value is judged the way each reader uses it. A Docker build
  context and an AgentCore code bundle (at boot and on a soft reload) place it
  UNDER the manifest's directory, as they always have.
- The `start-cloudfront` S3 origin uses an absolute value as written, and
  accepts one outside the output directory — with a WARNING naming it — only
  as a `cdk synth --no-staging` source folder: `--no-staging` writes the
  asset's absolute source directory, so refusing every such value would reject
  the output of a documented CDK flag. It is ACCEPTED only when BOTH hold,
  judged on real paths (symbolic links followed):
  - it lies inside your PROJECT — the git work tree holding the output
    directory (the nearest ancestor with a `.git` directory or file), or the
    current directory when that CONTAINS the output directory or is itself a
    git work-tree root — so a monorepo sibling such as `packages/web/dist`
    beside `packages/infra/cdk.out` works; and
  - no directory between that project root and the folder is a credential or
    version-control directory (`.git`, `.hg`, `.svn`, `.ssh`, `.aws`,
    `.gnupg`, `.docker`, `.kube`, `.config`, `.azure`, `.gcloud`,
    `.terraform`, `.npm`, `.pnpm-store`, `.yarn`, `.cache`, `.local`,
    compared case-insensitively). Other hidden build folders — VitePress's
    `docs/.vitepress/dist`, Nuxt's `.output/public`, SvelteKit's
    `.svelte-kit/output` — are fine.

  Everything else is REFUSED, naming the rule — including `/`, your home
  directory or any directory containing it, any directory containing the
  output directory, and the project root itself. A current directory that is
  `/` or your home directory (or contains it) never counts as a project root.
  An origin accepted this way is served only from inside THAT directory — a
  symbolic link in it pointing elsewhere is not served — and never serves a
  hidden entry in it (`/.env`, `/.git/...`, or a link leading to one), except
  under `/.well-known/`.
- The `--watch` soft-reload source of a container image also uses an absolute
  value as written, but there one outside the output directory is REFUSED:
  the image's own build places an absolute value under the manifest's
  directory, so a `--no-staging` assembly never reaches a soft reload.
- A value naming the output directory ITSELF is accepted with a warning, since
  it hands the whole assembly — every template and every staged asset — to the
  reader.

The BuildKit options a Docker asset carries (`dockerFile`,
`dockerBuildContexts`, `dockerBuildSecrets`, `dockerBuildSsh`, `cacheFrom`,
`cacheTo`, `dockerOutputs`) are forwarded to `docker build` as written, matching
the CDK CLI — a project legitimately points a `--secret` or a build context
outside the assembly. A warning names each one that reads, or writes, a host
path outside the assembly, because the CloudFormation template does not show
them.

### Image references

cdk-local passes a container image to `docker run`, `docker pull`,
`docker create`, `docker tag` and `docker image inspect` as a bare argument, so
it refuses an image reference docker would read as an option. The reference
must start with a letter or a digit, or `[` for an IPv6 registry host, and must
not contain whitespace or control characters; every reference docker accepts
(`nginx`, `registry:5000/app`, `[2001:db8::1]:5000/app`, a `@sha256:` digest,
ECR, `public.ecr.aws`, `ghcr.io`, `docker.io/library/...`) passes. The check
covers every command that starts a container. `run-task`, `start-service` and
`start-alb` refuse an ECS container's `Image` while resolving the task, naming
the container and task; pass `--image-override` to build that container from a
local Dockerfile instead. `invoke-agentcore` and `start-agentcore` name the
AgentCore Runtime.

### Ephemeral storage (`/tmp` cap)

When a Lambda's template declares `Properties.EphemeralStorage.Size`
(typical CDK shape:
`new lambda.Function(this, 'X', { ephemeralStorageSize: cdk.Size.gibibytes(2) })`),
`cdkl invoke` adds `--tmpfs /tmp:rw,size=<N>m` to the `docker run`
command so the container's `/tmp` is a memory-backed filesystem capped
at the templated value (`N` MiB; `cdk.Size.gibibytes(2)` serializes to
`2048`). Handlers that exceed the deployed cap fail locally with
`ENOSPC` the way they would on AWS, and handlers that detect free space
via `statvfs` / `df` see the configured cap rather than the host's
overlay-fs.

Applies to both ZIP and IMAGE (container) Lambdas — `--tmpfs` overlays
mount-time inside any container regardless of base image. Container
Lambdas get an `[info]` log line at startup so users notice the
`/tmp` override on top of whatever their Dockerfile placed there.

When `EphemeralStorage` is absent, no `--tmpfs` is emitted and the
container's `/tmp` is whatever the base image provides (AWS Lambda
base images don't mount a sized tmpfs themselves). Templates over the
AWS 10240 MiB (10 GiB) ceiling hard-error at resolve time with an
actionable message rather than hanging on a `docker run` that AWS
would have refused anyway. Intrinsic-valued `Size` entries (the
`{Ref: 'SomeParam'}` shape) drop silently to no-`--tmpfs` since local
invoke cannot resolve them without the Parameters context the deploy
engine has.

The same cap applies to `cdkl start-api`'s warm container pool — each
cold-started container for a Lambda with `EphemeralStorage` gets the
same sized `/tmp`.

### Lambda Managed Instances

A function on a capacity provider is still an `AWS::Lambda::Function` —
it only adds `CapacityProviderConfig` (CDK:
`new lambda.CapacityProvider(...).addFunction(fn)`). `cdkl invoke` and
`cdkl start-api` run it like any other function, in the same RIE
container. `CapacityProviderConfig`, `FunctionScalingConfig` and the
`AWS::Lambda::CapacityProvider` resource are not read: there are no EC2
instances locally, and each local container serves one request at a time
(on AWS one execution environment serves several concurrently).

### `invoke` exit codes

- `0` — RIE answered, regardless of whether the handler returned a
  success payload OR an error payload. Lambda-style: a thrown handler
  produces a 200 with an error structure on AWS, and we mirror that.
- `1` — cdk-local-side errors before/after the handler ran: Docker not
  installed, image pull failed, target not found, RIE port unreachable
  after the readiness window, container exited before responding.

### v1 scope (out of scope, deferred)

| Out of scope | Deferred to |
| --- | --- |
| Cross-account / cross-region / pre-existing-ARN Lambda Layers | Future PR (same-stack `AWS::Lambda::LayerVersion` refs are supported in v1; literal ARNs hard-error — see "Lambda Layers" section above) |
| `Fn::GetAtt` in `--from-cfn-stack` Lambda env | Read from the deployed resource through Cloud Control `GetResource`, else recovered from the deployed function's `Environment.Variables` (`lambda:GetFunctionConfiguration`) |
| `Fn::If` / `Fn::FindInMap` etc. in `--from-cfn-stack` (substitution engine; `Fn::Select` / `Fn::Split` are supported) | Future PR (warn + drop today, unless present in the deployed function's env) |
| SQS / S3 event source emulation | Future PR |
| VPC simulation | Never (local can't replicate VPC) |
| Custom Resources (`Custom::*`) | Never — these are invoked by the deploy framework, not by users. cdk-local surfaces a clear error pointing at the underlying ServiceToken Lambda. |

## `start-api` (long-running local API server)

`cdkl start-api` stands up a long-running HTTP server that maps
synthesized API Gateway routes (REST v1, HTTP API, WebSocket) and
Lambda Function URLs to local Lambda invocations against the AWS
Lambda Runtime Interface Emulator. Modeled on `sam local start-api`
but reusing cdk-local's synthesis, asset, and route-discovery
plumbing — no `template.yaml` round-trip.

**Requires Docker.** As with `cdkl invoke`, the first run pulls the
Lambda base image (~600MB once per machine). Pass `--no-pull` on
subsequent runs to skip the layer check.

```bash
cdkl start-api                              # auto-allocate one port PER discovered API
cdkl start-api --port 3000                  # first API → 3000, second API → 3001, ...
cdkl start-api MyAdminApi                   # logical id (single-stack apps)
cdkl start-api MyStack/MyAdminApi           # OR: CDK Construct path (prefix-matched)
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

Pass an optional positional `<target>` to launch exactly one server
for the named API. The same target syntax `cdkl invoke` / `cdkl
run-task` use applies here — the whole `cdkl *` family addresses
resources consistently:

1. **Bare logical id** — `MyHttpApi`. **Single-stack apps only** ([a `cdk.Stage` stack counts](#target-resolution));
   in multi-stack apps cdk-local rejects this form with a
   disambiguation hint. The id is the HTTP API / REST API logical id,
   or (for Function URLs) the backing Lambda's logical id.
2. **Stack-qualified logical id** — `MyStack:MyHttpApi`. Works in any
   app size; required when the same bare id exists in two stacks.
3. **CDK Construct path / display path** — `MyStack/MyHttpApi/Resource`.
   Exact match against the resource's `aws:cdk:path` metadata.
4. **CDK Construct path prefix** — `MyStack/MyHttpApi`. Matches when
   the input is a strict ancestor of the resource's `aws:cdk:path`:
   CDK's `new apigw2.HttpApi(stack, 'MyHttpApi')` synthesizes the L1
   child at `MyStack/MyHttpApi/Resource`, so `cdkl start-api
   MyStack/MyHttpApi` resolves cleanly without having to type the
   synthesized `/Resource` suffix.

For Function URLs, the path forms reference the **backing Lambda's**
`aws:cdk:path`, not the auto-generated URL resource — so `cdkl
start-api MyStack/MyHandler` matches the Function URL declared by
`new lambda.Function(this, 'MyHandler').addFunctionUrl()`.

Routes from templates without `aws:cdk:path` metadata (hand-rolled
`cfn.Resource` defs, or older CDK that didn't emit the metadata)
still match by bare logical id (form 1) and by stack-qualified logical
id (form 2) — only the path forms (3, 4) need the metadata.

### Discovered routes

| Source | CFn types |
| --- | --- |
| HTTP API | `AWS::ApiGatewayV2::Api` (`ProtocolType: HTTP`), `AWS::ApiGatewayV2::Route`, `AWS::ApiGatewayV2::Integration` |
| REST v1 | `AWS::ApiGateway::RestApi`, `AWS::ApiGateway::Resource`, `AWS::ApiGateway::Method`, `AWS::ApiGateway::Stage` |
| Function URL | `AWS::Lambda::Url` |

Per-route classification (boot never aborts on per-integration
unsupportedness):

| Class | Trigger | Behavior |
| --- | --- | --- |
| Normal AWS_PROXY | AWS_PROXY integration with a resolvable Lambda Arn | Dispatched to the Lambda via the container pool. |
| Streaming REST v1 AWS_PROXY | `AWS::ApiGateway::Method` with `Integration.ResponseTransferMode: STREAM` and the `:lambda:path/2021-11-15/functions/<fn>/response-streaming-invocations` Uri (what `LambdaIntegration({ responseTransferMode: ResponseTransferMode.STREAM })` synthesizes) | Dispatched like a streaming Function URL: the handler receives the normal REST v1 proxy event, and its `{statusCode, headers, multiValueHeaders?, cookies?}` prelude + 8-NULL-byte delimiter + raw body is piped to the client with `Transfer-Encoding: chunked` ([AWS contract](https://docs.aws.amazon.com/apigateway/latest/developerguide/response-transfer-mode-lambda.html)). Same local RIE buffering caveat as the streaming Function URL row. Stricter than a Function URL, as API Gateway is: a handler whose output has no metadata prelude + 8-NUL delimiter, or whose delimiter is not within the first 16 KB, gets HTTP 500 with the cause logged; a prelude that omits `statusCode` answers 200. A `STREAM` mode paired with the buffered `2015-03-31` Uri (or the reverse), the streaming Uri on a Lambda non-proxy `AWS` integration, an HTTP API v2 integration, or an authorizer surface as 501 with the reason, since API Gateway does not support those combinations. |
| Synthetic CORS preflight | REST v1 `HttpMethod: OPTIONS` + `Integration.Type: MOCK` + `IntegrationResponses[].ResponseParameters` carries literal `method.response.header.*` pairs (the shape CDK's `defaultCorsPreflightOptions` synthesizes) | Captured at boot. The HTTP server returns the captured status + headers directly on OPTIONS without invoking any Lambda. |
| Streaming Function URL | `AWS::Lambda::Url` with `InvokeMode: RESPONSE_STREAM` | Dispatched via the RIE streaming protocol: the request goes out with `Lambda-Runtime-Function-Response-Mode: streaming` and the response body's JSON prelude (`{statusCode, headers, cookies?}` + an 8-NULL-byte separator + raw body) is parsed; the body Readable is piped to the HTTP client with `Transfer-Encoding: chunked`. Note: AWS's local RIE buffers the response (verified empirically against `public.ecr.aws/lambda/nodejs:20`), so curl observes the chunks in one block locally even though cdk-local's pipe / chunked-encoding machinery works correctly — real incremental delivery only manifests against the deployed Lambda runtime. |
| REST v1 non-AWS_PROXY | `Integration.Type` is one of `MOCK` (non-CORS-preflight), `HTTP_PROXY`, `HTTP`, or `AWS` (Lambda non-proxy). | Dispatched via the per-kind handler in [src/local/rest-v1-integrations.ts](../src/local/rest-v1-integrations.ts). MOCK / HTTP / AWS apply VTL request + response templates via the hand-rolled engine at [src/local/vtl-engine.ts](../src/local/vtl-engine.ts). HTTP_PROXY forwards verbatim with `RequestParameters` mappings. AWS Lambda non-proxy uses the same container pool as AWS_PROXY but transforms event payload + response via VTL and routes errors through `IntegrationResponses[].SelectionPattern`. |
| Deferred-error unsupported | REST v1 AWS integration targeting a non-Lambda service (`:s3:path/...` / `:sqs:action/...` etc.); HTTP_PROXY / HTTP with a non-literal `Uri` (cdk-local does not resolve Fn::Sub / Fn::Join in HTTP Uris); HTTP API v2 service integrations (`IntegrationSubtype` set); Function URLs with an unrecognized `AuthType` (anything other than `'NONE'` / `'AWS_IAM'`); routes whose Lambda Arn intrinsic cannot be resolved against the same template (cross-stack / imported references) | Boot continues. The route appears in the route table tagged `[501 Not Implemented]` and a `[warn]` line per route is printed up front. When the route is hit at request time, the HTTP server returns HTTP 501 with `{"message": "Not Implemented", "reason": "<the discovery reason>"}` in the JSON body, without invoking any Lambda. |
| Hard error | Template-structural problems the discovery layer cannot generate a meaningful route from: missing `Integration` on a Method, non-Ref `RestApiId` / `ApiId`, malformed Route `Target`, ParentId chain failures, missing `PathPart`, unresolvable `TargetFunctionArn` on a Function URL | Boot aborts via `RouteDiscoveryError` with every offending route listed in a single message. |

The deferred-error class lets you run the supported subset of an API
locally even when the CDK app contains direct AWS-service integrations,
WebSocket routes, or other unimplemented shapes — only the unsupported
routes themselves return 501; everything else dispatches as normal.

### REST v1 non-AWS_PROXY integrations

`cdkl start-api` emulates all four non-AWS_PROXY REST v1 integration
types end-to-end:

| Type | Behavior | Notes |
| --- | --- | --- |
| `MOCK` | Renders `Integration.RequestTemplates['application/json']` (VTL) to extract `{"statusCode": N}`; matches against `IntegrationResponses[].StatusCode`; renders the picked entry's `ResponseTemplates[<content-type>]` (VTL) against an empty input context (`$inputRoot = null`). | When no request template is set, defaults to the entry with no `SelectionPattern`. `ResponseParameters` header literals (`'value'`) apply; mapping expressions (`integration.response.*` / `context.*`) are warn-and-skipped. |
| `HTTP_PROXY` | Forwards the HTTP request to `Integration.Uri` with `{paramName}` path-placeholder substitution. Honors `Integration.IntegrationHttpMethod`. Applies `Integration.RequestParameters` (header `'literal'` / `method.request.header.X` mappings; querystring / path mappings are recognized but logged-and-skipped — use `{param}` URI substitution instead). | Forwards the upstream body verbatim. `IntegrationResponses[].SelectionPattern` (regex against the upstream status as a string) drives the final HTTP status; `ResponseParameters` applies. |
| `HTTP` (non-proxy) | HTTP_PROXY + VTL on both directions: `RequestTemplates[<content-type>]` transforms the body before sending; `IntegrationResponses[].ResponseTemplates[<content-type>]` transforms the upstream body before returning. | Same `RequestParameters` semantics as HTTP_PROXY. |
| `AWS` (Lambda non-proxy) | VTL request template synthesizes the Lambda event payload (parsed as JSON when the rendered template is valid JSON, otherwise passed through as a string — matches AWS-deployed behavior). The Lambda runs in the same warm RIE container pool as AWS_PROXY. Error envelope (`{errorMessage, errorType?, stackTrace?}`) routes through `SelectionPattern` against `errorMessage`. Response template runs with `$inputRoot = <parsed Lambda return value>`. | Direct AWS-service integrations (`Type: 'AWS'` with `Uri` pointing at `:s3:path/...` / `:sqs:action/...` / etc.) are NOT emulated locally — they surface as deferred-501 unsupported routes. Deploy to AWS or pin a public HTTP_PROXY to a mock service. |

The VTL engine at [src/local/vtl-engine.ts](../src/local/vtl-engine.ts)
implements a hand-rolled minimal subset of AWS API Gateway's VTL spec.
Supported features:

- Variable references: `$var`, `${var}`, `$obj.field.subField`
- Built-ins:
  - `$input.body` — raw request body
  - `$input.json('$.path')` — JSON-stringified slice (primitives JSON-quoted)
  - `$input.path('$.path')` — native value
  - `$input.params()` — `{header, querystring, path}` union
  - `$input.params('name')` — path > query > header precedence
  - `$input.params('header').<name>` / `.querystring` / `.path`
  - `$context.requestId` / `httpMethod` / `resourcePath` / `stage`
  - `$context.identity.sourceIp` / `userAgent`
  - `$util.escapeJavaScript(s)` / `base64Encode` / `base64Decode` / `urlEncode` / `urlDecode` / `parseJson`
- Directives: `#set($var = expr)`, `#if(cond)` / `#elseif` / `#else` / `#end`, `#foreach($x in $list)` / `#end`, `##` line comments
- Operators: `&&`, `||`, `!`, `==`, `!=`, `<`, `<=`, `>`, `>=`
- JSONPath subset: `$`, `$.field`, `$.field.sub`, `$.array[index]`, quoted-string bracket keys

**Intentionally NOT supported** (any usage surfaces `VtlEvaluationError`
with the offending construct named in the message — converted to
HTTP 502 + reason JSON body at request time):

- Velocity arithmetic operators (`+ - * /`) outside literal concat
- User-defined `#macro`
- `#parse` / `#include`
- Range operator (`[1..5]`)
- `$velocityCount` and other Velocity context built-ins
- JSONPath filter expressions (`$..items`, `$.items[?(@.x > 5)]`)

### Routing precedence

3 tiers per AWS docs: full match → greedy `{proxy+}` → `$default`.
Within "full match" tier, more literal segments win as a best-effort
tie-break (AWS does not formally specify multi-route precedence within
the same tier; cdk-local uses literal-segment count as a heuristic).

### Flags

| Flag | Default | Notes |
| --- | --- | --- |
| `--port <port>` | auto-allocate | First API server's port (subsequent APIs get `port+1`, `port+2`, ...). Pass `0` (default) to auto-allocate each. The actual port assignment is printed at startup. |
| `--host <host>` | `127.0.0.1` | Bind address. |
| `--stack <name>` | single-stack auto-detect | Required when the app has multiple stacks AND no other selector identifies the target. In multi-stack apps the synth stack is picked from the first match of: (1) `--stack <name>`, (2) `--from-cfn-stack <explicit-name>`, (3) the positional target's stack — the one whose display path prefixes it (e.g. `MyStack/MyApi` → `MyStack`, `MyStage/Api/MyApi` → the Stage stack `MyStage/Api`), (4) `--all-stacks` (serve every stack). |
| `--all-stacks` | off | Serve every stack's API in a multi-stack app (each API on its own port) instead of erroring out for an ambiguous selection. Refused when two served stacks declare the same logical id for a served Lambda or API — always the case for one `cdk.Stage` instantiated twice — since start-api cannot serve both under one id; serve one stack at a time with `--stack`. Mutually exclusive with a positional target, `--stack`, and an explicit `--from-cfn-stack <name>`; the bare `--from-cfn-stack` flag stays compatible (binds each routed stack to its own CFn stack). No-op in a single-stack app. |
| `--warm` | off | Pre-start one container per discovered Lambda at server boot. Trades RAM for first-request latency. |
| `--per-lambda-concurrency <n>` | `2` | Pool size cap per Lambda. Max 4 in v1; above-cap values are clamped with a warn. |
| `--no-pull` | off | Skip `docker pull`. |
| `--container-host <host>` | `127.0.0.1` | IP the host uses to bind/probe the RIE port. Must be a numeric IP — `docker run -p <ip>:<port>:8080` rejects hostnames like `host.docker.internal`. |
| `--debug-port-base <port>` | unset | Allocate a contiguous `--inspect-brk` port range across Lambdas (one per Lambda). A request hangs until you attach a debugger: while this flag is set every function's `Timeout` is lifted to 36000 seconds (as SAM CLI does). |
| `--env-vars <file>` | unset | SAM-shape JSON: `{"LogicalId":{"KEY":"VALUE"}, "Parameters":{...}}`. Same format as `cdkl invoke`. |
| `--assume-role <arn-or-pair>` | unset | Repeatable. Bare `<arn>` = global default; `<LogicalId>=<arn>` = per-Lambda override. Per-Lambda > global > unset (developer creds passed through). |
| `--watch` | off | Hot reload: re-synth + re-discover routes when the CDK app's source tree (the directory holding `cdk.json`) changes. Honors `cdk.json` `watch.include` / `watch.exclude`; `cdk.out/`, `cdk.context.json`, `node_modules`, and `.git` are always excluded so the reload's own re-synth writes never re-trigger it. 500ms debounce. Synth failures keep the previous version serving (warn-and-continue, never crashes the server). |
| `--stage <name>` | first attached | Select an API Gateway Stage by `StageName`. Drives `event.stageVariables` (REST v1 + HTTP API v2). When the override doesn't match any Stage on a given API, that API's routes get `stageVariables: null` and the CLI emits a warn line up front. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack and substitute `Ref` / `Fn::ImportValue` / supported `Fn::Sub` / `Fn::Join` placeholders + AWS pseudo parameters in Lambda env vars with the deployed physical IDs / exports. **The bare form is the typical shape** — `cdkl start-api MyStack/MyApi --from-cfn-stack` resolves to the CDK stack name (`MyStack` here) per routed stack. Pass an explicit value (`--from-cfn-stack <name>`) only when the deployed CFn stack name differs from the CDK stack name (e.g. CDK's `stackName` prop was overridden). The explicit form is rejected when more than one stack is routed in one invocation; the bare form is fine for multi-stack. `Fn::GetAtt` is read from the deployed resource through Cloud Control; what that cannot answer in a routed Lambda's OWN env is recovered from the deployed function's resolved `Environment.Variables` via `lambda:GetFunctionConfiguration`. Re-runs against fresh CFn data on every hot-reload firing (`--watch`). ListStackResources failures degrade per-stack to warn-and-fall-back so an unreadable stack never aborts the server. |
| `--stack-region <region>` | auto | Region used to construct the CloudFormation client for `--from-cfn-stack`. |
| `--mtls-truststore <path>` | unset | PEM-encoded CA bundle for client-certificate verification. When set, the server switches from HTTP to HTTPS and the TLS handshake rejects clients whose certificate doesn't chain to one of these CAs. Must be set together with `--mtls-cert` + `--mtls-key`; partial flag sets are rejected. See the "mTLS (mutual TLS)" section below for the openssl recipe + event-shape details. |
| `--mtls-cert <path>` | unset | PEM-encoded server certificate for mutual TLS. Self-signed is fine for local dev. Must be set together with `--mtls-truststore` + `--mtls-key`. |
| `--mtls-key <path>` | unset | PEM-encoded server private key matching `--mtls-cert`. Must be set together with `--mtls-truststore` + `--mtls-cert`. |

Without these flags, a custom domain in the template that declares
`MutualTlsAuthentication` is warned at startup: its routes are served without
client certificates.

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

### Hot reload (`--watch`)

When `--watch` is set, cdk-local installs a
[chokidar](https://github.com/paulmillr/chokidar)-backed file watcher
over the CDK app's **source tree** — the synth working directory, which
is where `cdk.json` lives. Editing handler or construct source and
saving triggers a debounced (500ms window) reload, so no separate
`cdk watch` / `cdk synth` process is needed.

Reloads run one at a time. Changes that land while a reload is running
are collected into ONE follow-up reload, so a directory that keeps
changing never queues more than one. `^C` / SIGTERM stops the watcher,
drops that follow-up, lets the running reload stop at its next step, and
then tears everything down. This holds for every `--watch` command.

The watch set honors `cdk.json`'s `watch.include` / `watch.exclude`
globs (mirroring `cdk watch`); `watch.include` defaults to `**` and a
missing `watch` block is not an error. These paths are ALWAYS excluded:

- the synth **output directory** (`cdk.out/`, or the `--output` value),
- `cdk.context.json` (a synth rewrites it when the app does a context lookup),
- the OS temp directory, when `TMPDIR` points under the project (cdk-local
  stages its temporary files there),
- `node_modules`,
- `.git`.

Those are the files cdk-local itself writes into the watched tree (plus two
directories skipped for traversal cost), so its own writes can never trigger a
reload. A file YOU write there is not excluded: for example
`cdkl start-service ... --watch > app.log` writes `app.log` into the project,
and each log line would fire a reload. List it in `cdk.json`:

```json
{ "watch": { "exclude": ["*.log"] } }
```

or send the log outside the project (`> /tmp/app.log`).

Excluding the output directory is load-bearing for correctness: each
reload re-synths INTO `cdk.out/`, so watching it would make the reload's
own writes re-trigger the watcher forever. Because the output directory
is pruned, those re-synth writes are invisible to the watcher and there
is no reload loop.

A qualifying change triggers the reload sequence:

1. Re-run `cdk synth`.
2. Re-run route discovery, stage resolution, and CORS-config
   extraction.
3. Build per-Lambda specs + a fresh container pool.
4. Atomically swap the server state. Routes added / removed / changed
   take effect on the next request.
5. Dispose the previous pool in the background — in-flight requests
   complete against the old containers; new requests hit the new
   pool.

Synth failures during reload do NOT crash the server. The previous
version keeps serving and the CLI emits a `[warn]` line naming the
failure. Reloads serialize, so a burst of file changes coalesces to
one synth.

### CORS preflight

cdk-local's HTTP server intercepts OPTIONS preflight requests for HTTP
API v2 routes whose `AWS::ApiGatewayV2::Api` has a `CorsConfiguration`:

- Match `Origin` against `AllowOrigins` (literal entries or `*`).
- Match `Access-Control-Request-Method` against `AllowMethods`.
- Match each `Access-Control-Request-Headers` entry against
  `AllowHeaders` (case-insensitive).
- Respond `204 No Content` with the canonical `Access-Control-Allow-*`
  headers, plus `Access-Control-Max-Age` / `Access-Control-Expose-Headers`
  / `Access-Control-Allow-Credentials` when configured.
- Always set `Vary: Origin` so downstream caches (browser / CDN) do
  not share the response across origins (load-bearing whenever
  `Access-Control-Allow-Origin` was derived from the request — the
  wildcard echo, literal-origin echo, and `AllowCredentials` echo
  paths all qualify).

When `AllowCredentials: true` AND the origin matched via `*`, the
response echoes the request's literal `Origin` (browser fetch spec
disallows `*` + credentials).

`Access-Control-Request-Headers` lists are validated strictly: a
malformed entry (e.g. `"Content-Type,,Authorization"` — a trailing /
embedded empty entry) rejects the preflight rather than silently
skipping the empty entry. This matches AWS's stricter HTTP API
behavior on preflight headers.

When the user has registered an explicit OPTIONS method on a path
(an `AWS::ApiGatewayV2::Route` whose `RouteKey` is `OPTIONS /...`)
**on the same API as the matched route**, preflight interception is
skipped — the user's Lambda owns the OPTIONS surface. The same-API
filter is load-bearing in multi-API stacks: an explicit OPTIONS
route on Stack B's REST v1 API at the same path no longer suppresses
preflight on Stack A's HTTP API v2.

REST v1 (`AWS::ApiGateway::*`) CORS via Mock OPTIONS methods IS
intercepted when the synthesized template matches CDK's
`defaultCorsPreflightOptions` shape: `HttpMethod: 'OPTIONS'` +
`Integration.Type: 'MOCK'` + `IntegrationResponses[].ResponseParameters`
carrying literal `method.response.header.Access-Control-Allow-*` pairs.
The headers are extracted at boot (AWS's `"'value'"` single-quote
wrappers are stripped) and the HTTP server returns the captured
status and headers directly on OPTIONS requests — no Lambda
invocation, no VTL evaluation. The default status code is 204
(matches the CDK default); intrinsic-valued (`Fn::Sub` / `Ref` etc.)
`ResponseParameters` are dropped silently because cdk-local cannot
evaluate VTL locally, and if the drop leaves zero header literals the
route falls back to the deferred-error 501 class.

Other REST v1 MOCK shapes (non-OPTIONS methods, MOCK without literal
header parameters, MOCK with VTL `RequestTemplates` that produce custom
bodies) are dispatched via the full MOCK handler — see the "REST v1
non-AWS_PROXY integrations" section above.

### Stage variables

`event.stageVariables` is populated from the selected Stage's
`Variables` (REST v1) / `StageVariables` (HTTP API v2) map.

- **Default**: the first Stage attached to each API in template
  order.
- **`--stage <name>`**: select a Stage by `StageName`. Applied per-API
  — a `--stage prod` override against an app with three APIs picks
  the matching Stage on each. APIs without a matching Stage get
  `stageVariables: null` and surface a warn line at startup. The
  resolved stage name is threaded into `event.requestContext.stage`
  for **both** REST v1 and HTTP API v2 routes. AWS supports named
  stages on HTTP API v2 (`CreateStage` accepts any name; `$default`
  is the auto-deploy default but not the only option), so a v2
  template that pins a named Stage gets that name surfaced through
  the integration event — matching what the deployed endpoint would
  emit. v2 APIs without a templated Stage continue to use
  `'$default'`.
- **Function URL** routes don't have a Stage — `stageVariables` stays
  `null` regardless of the flag.
- **Intrinsic-valued entries** (`Ref`, `Fn::GetAtt`, `Fn::Sub`) in
  the Stage's `Variables` map are dropped with a warn (the local
  server has no deploy state to resolve them against without
  `--from-cfn-stack`).

### Container lifecycle

- One pool per Lambda. Each container's RIE port is bound to its own
  free host port (`pickFreePort`); the user-facing HTTP server stays on
  the single `--port`.
- `acquire()` returns the first idle container in the pool; lazy-grows
  up to `--per-lambda-concurrency` under a per-Lambda mutex. Above the
  cap, requests queue.
- `release()` returns the container to the pool and starts a 60s idle
  timer. Idle GC fires after 60s of inactivity per pool.
- Containers are named `cdkl-<logicalId>-<pid>-<rand>` so an
  external sweep can mop up orphans (`docker ps --filter
  name=cdkl-`).

### Lambda Layers in `start-api`

`cdkl start-api` resolves same-stack `AWS::Lambda::LayerVersion`
references the same way `cdkl invoke` does — see the **Lambda Layers**
section under `invoke` above for the full rules (supported reference
shapes, last-layer-wins on file collision, the single merged `/opt`
bind mount, hard-error cases). The merge happens once per Lambda at
server boot (not per request); the merged tmpdir is removed by the
graceful shutdown path. Single-layer Lambdas skip the copy and
bind-mount the layer's asset dir directly.

### Container Lambdas (`Code.ImageUri`) in `start-api`

`cdkl start-api` supports `lambda.DockerImageFunction` /
`Code.ImageUri` on the same terms as `cdkl invoke` (see the
**Container Lambdas** section under `invoke` above). At server boot —
and on every `--watch` reload — cdk-local resolves each container
Lambda's image once: **local-build** from the `cdk.out` asset manifest
when the synthesizer produced a matching `dockerImages` entry (then
`docker build` runs against the recorded build context), or
**ECR-pull** fallback when no asset matches. The resulting
deterministic `cdkl-invoke-<hash>` tag goes into the warm
container pool; the pool runs `docker run` against it verbatim — no
`/var/task` bind-mount, no base-image pull, `ImageConfig.Command` /
`ImageConfig.EntryPoint` / `ImageConfig.WorkingDirectory` /
`--platform` (from `Architectures`) all threaded through, under the
Runtime Interface Emulator cdk-local mounts into every container image
(resolved at the same times; see
[Images without the Runtime Interface Emulator](#images-without-the-runtime-interface-emulator)). Container
Lambdas silently ignore `Properties.Layers` (matches AWS's invoke-time
behavior — layers are baked into the image at build time on the IMAGE
branch). Hot reload (`--watch`) detects Dockerfile / build-context
changes via the content-addressed image tag: a real source edit flips
the tag at the next reload's `docker build`, the spec signature
compares unequal, and the pool entry tears down + restarts so the next
request sees the new image.

### Graceful shutdown

`SIGINT` / `SIGTERM` / `uncaughtException` / `unhandledRejection` all
run the same dispose path: drain in-flight requests, tear down every
container (tolerating per-container removal failures — logged at warn,
loop continues). The verify-time `docker ps --filter` sweep is the
defense-in-depth backstop.

A second `^C` does not abandon the dispose: it reports that the
shutdown is still running. A third `^C` bypasses dispose and exits
immediately so the user can escape a hung Docker daemon; the skipped
containers are reported with the `docker ps` cleanup command.

### `start-api` exit codes

- `1` — startup failure (Docker missing, port bind failed, route
  discovery rejected) OR uncaught exception during the run.
- `130` — stopped by SIGINT.
- `143` — stopped by SIGTERM. Both are the shell convention (128 + the signal
  number) and follow the same graceful shutdown; a clean stop is not `0`.

### `start-api` authorizers

cdk-local supports four authorizer kinds in front of any discovered
route:

- **Lambda TOKEN** (REST v1) — `AWS::ApiGateway::Authorizer.Type: 'TOKEN'`.
  The header named in `IdentitySource` (default
  `method.request.header.Authorization`) is forwarded to the authorizer
  Lambda as `event.authorizationToken`. The Lambda's `policyDocument` is
  evaluated as IAM evaluates it: a statement applies only when its `Action`
  (or `NotAction`) matches `execute-api:Invoke` and its `Resource` (or
  `NotResource`) matches the request's methodArn; an applying `Deny` wins
  over any `Allow`, and no applying `Allow` is a deny. A `Resource` is `*` or a
  full six-segment ARN; `*` / `?` never cross its first five `:` separators,
  and inside the resource part `*` spans `/` (so `.../prod/*` covers every
  method and path). What cdk-local cannot evaluate is read the way that
  denies: a `Condition` is never evaluated, so an `Allow` carrying one never
  grants and a `Deny` carrying one always applies (warned once per
  authorizer, the first time such a policy comes back); a shorter ARN pattern
  or an action without a `service:` prefix never matches in an `Allow` and
  always matches in a `Deny`. The local method ARN's partition, region and
  account are synthetic (`aws` / `local` / `123456789012`); its API id is the
  deployed one when a state source (`--from-cfn-stack`) supplies it, else
  `local`. A `Deny` naming the deployed partition / region / account still
  applies to its stage / method / path; an `Allow` naming them does not grant
  (build it from `event.methodArn`). With the deployed API id known, every
  statement compares the API id exactly, so a shared authorizer's
  `Deny NotResource <apiA>/*` lifts the Deny on apiA only. Without it, a
  `Deny` still applies whatever API id it names, and a `Deny` whose
  `NotResource` names a specific other API id is applied to every route it
  could cover (over-deny, warned once per authorizer) rather than lifted. A
  malformed statement (no `Effect` of exactly `Allow` / `Deny`, no
  `Action` / `NotAction` or both, likewise for `Resource`, or a non-string
  entry) makes the whole policy deny, as the deployed API rejects such a
  policy. Cached results keep the
  policy and re-evaluate it against each new methodArn, so a narrow Allow or
  Deny never leaks across routes. Allow → context
  flat under `event.requestContext.authorizer`. Policy-deny → HTTP 403,
  missing identity header → HTTP 401 without invoking the Lambda. An
  `IdentityValidationExpression` is applied as the deployed API applies it:
  a header value that does not match the WHOLE pattern → HTTP 401 without
  invoking the Lambda.
- **Lambda REQUEST** — REST v1 (`Type: 'REQUEST'`) and HTTP v2
  (`AuthorizerType: 'REQUEST'`). The full request snapshot (headers,
  query string, path parameters) is passed to the authorizer Lambda.
  HTTP v2 also accepts the simple `{ isAuthorized, context }` response
  shape in addition to the IAM-policy shape, which is evaluated as above.
  When ANY configured identity source (header, query string, stage variable)
  is missing or empty → HTTP 401 without invoking the Lambda: on HTTP v2
  whenever sources are configured, on REST v1 only while result caching is on
  (`AuthorizerResultTtlInSeconds` > 0; with caching off the Lambda is always
  invoked, as on the deployed API). A `context.*` / `$context.*` source is
  never treated as missing; one whose value cdk-local cannot produce locally
  (for example `requestId`) turns result caching off for that authorizer, so
  callers never share a cached decision.
- **Cognito User Pool** (REST v1) — `Type: 'COGNITO_USER_POOLS'`. The
  token from the `IdentitySource` header (default `Authorization`; a `Bearer `
  prefix is optional, as on the deployed API) is verified locally against the user pool's published
  JWKS. Allow → claims under `event.requestContext.authorizer.claims`. The
  token type and the method's `AuthorizationScopes` are checked as the
  deployed API checks them: a method without scopes accepts an ID token only,
  a method with scopes an access token whose `scope` claim carries at least
  one of them; an `IdentityValidationExpression` must match the token's
  whole `aud` claim. A token whose signature does not verify → HTTP 403
  (`{"Message":"Access Denied"}`); an expired one → HTTP 401
  (`{"message":"The incoming token has expired"}`); every other rejection
  (missing, malformed, unsigned, another issuer, wrong token type, missing
  scope) → HTTP 401 (`{"message":"Unauthorized"}`). A
  `CognitoUserPoolsAuthorizer` names its pool as `Fn::GetAtt <Pool>.Arn`;
  `--from-cfn-stack` resolves it from the deployed stack and verifies for
  real (an invalid token is denied). Without a state source the stack still
  boots, warns once per route, and the authorizer runs in the JWKS
  pass-through mode below.
- **JWT** (HTTP v2) — `AuthorizerType: 'JWT'`. Same JWKS-based
  verification, with `aud` / `client_id` matched against the
  `JwtConfiguration.Audience` allowlist; the token is read from the
  `IdentitySource` header (default `Authorization`) and the `Bearer ` prefix
  is optional. Both JWT kinds reject a token whose `nbf` or `iat` is more than
  60 seconds in the future (host clock skew) or not a number.
  Allow → claims under `event.requestContext.authorizer.jwt.claims`. Deny →
  HTTP 401. A route's `AuthorizationScopes` require the token's `scope` (or
  `scp`) claim to carry at least one of them, else HTTP 403
  (`{"message":"Forbidden"}`). An
  `HttpUserPoolAuthorizer`'s issuer and audience are intrinsics over the
  user pool and app clients; `--from-cfn-stack` resolves them from the
  deployed stack. Without a state source the stack still boots, warns
  once per route, and the authorizer runs in the JWKS pass-through mode
  below. An audience entry that does not resolve alone is warned and skips
  the audience check (signature, issuer and expiry are still verified).

`AuthorizationScopes` and an `IdentityValidationExpression` written as
intrinsics (CDK's `OAuthScope.resourceServer` emits a `Fn::Join` over the
resource server) resolve from the state source like the authorizer settings
above. The route claim checks are not applied to a token admitted by the JWKS
pass-through mode below, which verified nothing.

Auth settings `start-api` does not enforce locally are still served, never
silently: each warns once per route at startup, naming the route and the
setting — `ApiKeyRequired` (REST v1 method, WebSocket route; API keys live in
the deployed API), `AuthorizationScopes` on a route whose authorizer does not
check them (anything but a REST v1 Cognito / HTTP v2 JWT authorizer) or that
stayed an unresolved intrinsic, an `IdentityValidationExpression` that stayed
an unresolved intrinsic or is not a pattern the local server can evaluate, and
a RestApi resource `Policy`. The local server evaluates
`IdentityValidationExpression` as a JavaScript Unicode-mode pattern, so Java
syntax with no exact JavaScript equivalent (`\p{Alnum}`, `\A`, `\z`, an
escaped `\_`) is warned and not applied rather than applied with a different
meaning; `\w`, `\S` and plain character classes are applied as written. One
exception is not caught: Java's ASCII-only `\p{Alpha}` / `\p{Lower}` /
`\p{Upper}` are read as Unicode properties, so locally they also match a
non-ASCII character the deployed API would reject.

Authorizer results are cached per `(authorizer, identity)` for the TTL
declared by the authorizer (REST v1: `AuthorizerResultTtlInSeconds`,
default 300s, max 3600s; HTTP v2: 0 by default = no cache; JWT: cached
for `min(remaining-exp, 300s)`).

**JWKS-fetch failure → pass-through.** When the JWKS endpoint is
unreachable at startup, cdk-local warns and falls back to a pass-through
mode where every Bearer token is accepted as if valid (including
malformed / non-JWT garbage — a real JWT still gets its claims
surfaced into `event.requestContext.authorizer`, a malformed token
gets a synthetic `unknown` principal and an empty claims map):

```text
[warn] [cognito-jwt] JWKS unreachable at https://cognito-idp.us-east-1.amazonaws.com/us-east-1_xyz/.well-known/jwks.json: ...
        JWT validation will allow all tokens — local dev fallback. Configure
        network access to the JWKS URL to enable real signature verification.
```

The failure entry has a short TTL (~60s) so a transient blip doesn't
lock pass-through for the full 1hr success TTL — the next minute's
request retries the JWKS fetch. The pass-through warn line itself
re-emits every 5 minutes per JWKS URL (per-time-window dedup; #247):
back-to-back requests share one log line, but a long-running
`cdkl start-api` / `cdkl start-alb --watch` session continues to
surface the degraded-auth state periodically so the user notices that
auth is not being verified for the rest of the run.

This is a deliberate dev-tool tradeoff: surprising deny is worse than
warn+allow when the developer is iterating on a function and the JWKS
URL is unreachable. Note that the JWKS read itself honors `HTTPS_PROXY` /
`HTTP_PROXY` with `NO_PROXY` exemptions (see the README's "Corporate
proxy" section), so behind a forward proxy setting those variables is what
keeps the read out of this fallback. **Do NOT rely on this in any
shared environment** — the dev's machine accepts every token, including
forged ones. The 5-minute re-emit makes the degraded state visible in
the tail of the log so the dev knows whether the local server is
actually verifying signatures or has fallen through to accept-all.

`AWS_IAM` authorization is supported with **signature-verification-only**
semantics on BOTH REST v1 (`AuthorizationType: 'AWS_IAM'`) and Function
URLs (`AuthType: 'AWS_IAM'`) — see the next section. mTLS authorizers
and any non-TOKEN/REQUEST/COGNITO_USER_POOLS Type / non-REQUEST/JWT
AuthorizerType still hard-error at discovery with the offending route's
location named.

### `start-api` AWS_IAM authorizer (REST v1 + Function URL, signature verification only)

Routes that declare REST v1 `AuthorizationType: 'AWS_IAM'` OR Function
URL `AuthType: 'AWS_IAM'` boot and serve requests; cdk-local verifies
the inbound `Authorization: AWS4-HMAC-SHA256 ...` SigV4 signature
against the developer's **local** AWS credentials (the same default
credential chain every other cdk-local command uses):

1. Parse the header into `(Credential, SignedHeaders, Signature)`.
2. Reconstruct the canonical request per the AWS SigV4 spec.
3. Derive the signing key from the local secret access key + the
   request's date / region / service scope.
4. Constant-time compare the recomputed signature with the header's.

Before step 2, the credential scope must name the service the target signs
for (`execute-api` for a REST method, `lambda` for a Function URL, as the
endpoints `execute-api.<region>.amazonaws.com` and `lambda-url.<region>.on.aws`
are signed) and, when the region is known (the stack's literal `env` region,
else `--region` as given; never an environment default), that region. A request
signed for any other service or region is denied in every mode, warn-and-pass
included: its signature provably targets something else.

The payload hash in step 2 is the SHA-256 of the body unless
`x-amz-content-sha256` is one of the `SignedHeaders`: then a signed
`UNSIGNED-PAYLOAD` is used as written, and a signed hex digest must equal the
body's hash (a mismatch is denied before credentials are consulted, on every
path). An unsigned `x-amz-content-sha256` header is ignored.

Outcomes:

- **Valid signature with the dev's credentials** → request reaches the
  handler.
  - **REST v1**: the handler sees the access-key-id as
    `event.requestContext.authorizer.principalId` (flat v1 overlay).
  - **Function URL**: NO authorizer block is synthesized. The base v2
    event's `requestContext.authorizer` stays `null`. AWS-deployed
    Function URLs write principal context under
    `event.requestContext.authorizer.iam.{accessKey, accountId, callerId,
    userArn, ...}`, and cdk-local has no local IAM data plane to populate
    that block (no STS GetCallerIdentity per request, no policy
    emulation). Emitting principalId under `.lambda` would mislead
    handlers that defensive-read `.iam`, so the deployed and local
    behavior diverge only by absence of identity context — never by
    location.
- **No / malformed `Authorization` header**, **signature mismatch
  under the dev's own credentials**, or any other rejection → 403
  matching the deployed response:
  - REST v1: 403 (`{"message":"Missing Authentication Token"}`) for
    missing-identity, 403 (`{"message":"Forbidden"}`) for policy-deny —
    matches AWS-deployed API Gateway REST v1 IAM rejection (lowercase
    `message`).
  - Function URL: 403 (`{"Message":"Forbidden"}`) for both deny kinds —
    matches Lambda's deployed Function URL IAM rejection (capital
    `Message`).
- **Different `Credential` access-key-id than the dev has** (or no local
  AWS credentials configured) → the local server cannot reproduce a
  signing key it doesn't have, so verification is impossible. **Warn-and-pass
  by default**: the request reaches the handler with a placeholder
  principalId (`unverified-foreign-identity` / `unverified-no-creds`) plus a
  one-line warn. Local execution targets app logic and ergonomics, not an
  authorization boundary cdk-local cannot fully emulate, and the most common
  legitimate case (federated / Cognito Identity Pool / cross-account signers)
  is foreign by construction — so blocking it would be the wrong default. The
  placeholder principalId keeps identity-based handler authz from trusting a
  forged caller, and the deployed API Gateway still does the real
  verification + IAM evaluation. Pass `--strict-sigv4` to **deny** unverifiable
  requests instead (fail-closed).

  The warn is deduplicated per foreign access-key-id, best-effort: the server
  remembers the 256 most recently FIRST-warned ids (a repeat hit does not
  refresh an id's place in the queue), so a client cycling through more than
  that draws a repeat warning for one it has already seen. The
  bound is deliberately placed so it can only ever make cdk-local NOISIER --
  it never goes quiet on an access-key-id it has not warned about yet, since
  that one may be the federated signer you need told about.

  When the failure is that **no local credentials resolved at all**, the warn
  names the failure's class (plus a system-error code such as `ENOTFOUND` when
  the failure carries one) and the length of the credential chain's message,
  but not the message itself. The full text is printed at debug level -- run
  with `--verbose` (or set `CDKL_LOG_LEVEL=debug`) to see it, folded onto a
  single line (a line break in a message cdk-local does not control would
  otherwise forge a log line in the panel `cdkl studio` serves). The reason for holding it back is that the
  chain's error text is not cdk-local's to vouch for: the AWS SDK's
  `credential_process` provider copies Node's `Command failed: <command
  line>` into the error it raises, and a `credential_process` command line is
  an ordinary place to keep a passphrase. That text does not reach the log on
  today's SDK versions, which discard it in favour of a generic message -- so
  this is a precaution rather than a fix for something you can observe -- but
  a default-level line that `cdkl studio` also mirrors into the log ring it
  serves over HTTP is the wrong place to relay an error string cdk-local does
  not control, and `--verbose` costs you nothing.

  The STS calls behind `${AWS::AccountId}` resolution and `--assume-role` are
  governed by the same policy, with one difference: those wrap a call
  cdk-local made, so when STS itself answers (`ExpiredTokenException`,
  `AccessDenied`) the message is the diagnosis and keeps printing. See
  [Troubleshooting](./troubleshooting.md#an-sts-warn-says-the-message-was-withheld).
  Here there is no such call — the failure is always the local chain's — so
  the message is withheld unconditionally.

#### OAC-fronted Function URLs (auto-relaxed)

A Function URL declared with `AuthType: 'AWS_IAM'` is, in the
production-recommended CDK pattern
(`FunctionUrlOrigin.withOriginAccessControl`), fronted by a CloudFront
distribution that re-signs every origin request with CloudFront's own
identity via an Origin Access Control (OAC). The end client never signs
as the IAM principal — the Function URL's resource policy trusts
`cloudfront.amazonaws.com`, not the caller. Locally there is no CloudFront
in the path, so no client signature can reproduce CloudFront's.

cdk-local detects this from the synthesized template (a CloudFront origin
whose `DomainName` resolves to the Function URL and that carries an
`OriginAccessControlId` whose `SigningBehavior` is not `never`) and
**always warn-and-passes those routes — even under `--strict-sigv4`**,
because no local client signature can ever reproduce CloudFront's. (Other
AWS_IAM routes also warn-and-pass by default, but `--strict-sigv4` flips
them to fail-closed; OAC-fronted routes ignore it.) The startup notice
(below) lists OAC-fronted routes
separately so the relaxation is explicit.

**What is NOT verified locally** (deliberately out of scope):

- IAM resource / action / condition policy evaluation. The local
  server has no IAM data plane. Signature-verified callers reach the
  handler under their own identity; downstream authorization is the
  dev's responsibility. Use the deployed API to test the full IAM
  policy surface.
- STS temporary credentials' session-token validation against AWS.
  We accept whatever session-token the request was signed with.

At startup cdk-local emits a one-line warn naming every IAM-protected
route so the developer is aware of the signature-verification-only
boundary:

```text
[warn] 2 route(s) declare AuthorizationType: AWS_IAM — cdkl start-api
       verifies SigV4 signatures against your local AWS credentials, but does NOT
       emulate IAM policy evaluation (resource / action / condition rules).
       Signature-verified callers reach the handler under their own identity;
       downstream authorization is the dev's responsibility.
[warn]   - MyStack/ProtectedMethod
[warn]   - MyStack/AnotherProtectedMethod
```

OAC-fronted Function URLs (auto-relaxed, see above) are reported under a
separate line so their warn-and-pass behavior is explicit:

```text
[warn] 1 Function URL route(s) with AuthType: AWS_IAM are fronted by a CloudFront
       Origin Access Control. In production CloudFront re-signs the origin request,
       so no local client signature can be verified — cdkl start-api passes these
       through (warn-and-pass) and they ignore --strict-sigv4. Do NOT
       trust the request identity in handler code.
[warn]   - MyStack/StreamingFnUrl
```

Tooling that signs requests works out of the box — common helpers
include `aws-sigv4-sdk` (AWS SDK v3 signer), `curl --aws-sigv4`,
Postman's AWS Signature auth, and the `awscurl` CLI.

### `start-api` VPC-config Lambdas

Lambdas with `Properties.VpcConfig` set still run locally — cdk-local
does NOT block these — but the local container does NOT get attached
to the deployed VPC's subnets. Calls from the handler to private RDS /
ElastiCache / VPC-only endpoints will fail. cdk-local surfaces a
one-line warn at startup naming each affected Lambda:

```text
[warn] Lambda MyVpcLambda has VpcConfig — local container will reach external
        services via the host's network, NOT through the deployed VPC's
        NAT/private subnets. Calls to private RDS/ElastiCache will fail.
```

AWS SDK calls from the container still use the developer's shell
credentials (or `--assume-role`-issued temp creds) and reach the public
AWS endpoints; nothing about that path changes.

### `start-api` mTLS (mutual TLS)

`cdkl start-api` supports API Gateway custom-domain mutual TLS: when
all three `--mtls-truststore <path>` / `--mtls-cert <path>` /
`--mtls-key <path>` flags are set, the server switches from plain HTTP
to HTTPS and the TLS handshake itself enforces the client-certificate
trust check against the supplied CA bundle. Clients without a cert,
with a self-signed cert, or with a cert that doesn't chain to one of
the CAs in the trust store are rejected by Node's `tls` module BEFORE
the request reaches cdk-local's per-request handler — no per-request
code path is needed.

The verified client certificate is surfaced on the Lambda event under:

- **REST v1**: `event.requestContext.identity.clientCert`
- **HTTP API v2**: `event.requestContext.authentication.clientCert`

Both shapes match AWS API Gateway's deployed-mTLS event shape:

```json
{
  "clientCertPem": "-----BEGIN CERTIFICATE-----\n...",
  "subjectDN": "CN=client,O=example,C=US",
  "issuerDN": "CN=My CA,O=example,C=US",
  "serialNumber": "01:23:45:...",
  "validity": {
    "notBefore": "May 22 03:30:00 2026 GMT",
    "notAfter": "May 22 03:30:00 2027 GMT"
  }
}
```

mTLS runs ORTHOGONALLY to the existing TOKEN / REQUEST / COGNITO_USER_POOLS
/ JWT authorizers — the TLS handshake completes first (rejecting
unknown-CA clients), then the authorizer pipeline runs against the
already-authenticated client.

**Partial flag sets are rejected at CLI parse time** (the server never
boots in a half-configured state): if any of the three flags is set,
all three must be set. Leave all three unset for plain HTTP (the
default).

#### Generating a local CA + server + client cert with openssl

```bash
# 1. Create a local CA
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout ca-key.pem -out ca.pem \
  -subj "/CN=cdkl-ca" -days 365

# 2. Generate a server cert signed by the local CA
openssl req -newkey rsa:2048 -nodes \
  -keyout server-key.pem -out server-csr.pem \
  -subj "/CN=localhost"
openssl x509 -req -in server-csr.pem \
  -CA ca.pem -CAkey ca-key.pem -CAcreateserial \
  -out server-cert.pem -days 365

# 3. Generate a client cert signed by the local CA
openssl req -newkey rsa:2048 -nodes \
  -keyout client-key.pem -out client-csr.pem \
  -subj "/CN=client"
openssl x509 -req -in client-csr.pem \
  -CA ca.pem -CAkey ca-key.pem -CAcreateserial \
  -out client-cert.pem -days 365

# 4. Start the server with mTLS enabled
cdkl start-api \
  --mtls-truststore ca.pem \
  --mtls-cert server-cert.pem \
  --mtls-key server-key.pem

# 5. curl the server with the client cert
curl --cacert ca.pem \
  --cert client-cert.pem --key client-key.pem \
  https://localhost:<port>/items
```

#### mTLS scope

- The mTLS configuration is at the SERVER level (the equivalent of an
  API Gateway custom-domain `MutualTlsAuthentication.TruststoreUri`).
  cdk-local does NOT parse the synth template's
  `AWS::ApiGateway::DomainName` / `AWS::ApiGatewayV2::DomainName`
  resources — the CLI flags are the authoritative source. If your CDK
  app declares mTLS on a DomainName, you can re-use the same CA bundle
  locally by pointing `--mtls-truststore` at the file you uploaded to
  the deployed truststore S3 location.
- The server cert and key are for the LOCAL server only (clients
  connect to `localhost`). Self-signed is the typical case.
- AWS-deployed mTLS uses `MutualTlsAuthentication.TruststoreVersion`
  for live trust-store updates; the local server reads the
  `--mtls-truststore` file once at boot. Restart `cdkl start-api` to
  pick up a new CA bundle (the `--watch` reload pipeline does NOT
  re-read the mTLS materials).

### `start-api` v1 scope (out of scope, deferred)

| Out of scope | Deferred to |
| --- | --- |
| AWS_IAM authorizer (REST v1 + Function URL) — IAM policy evaluation (resource/action/condition). Signature verification IS implemented on both surfaces. | Out of scope (the local server has no IAM data plane) |
| REST v1 AWS integration with non-Lambda service backend (`:s3:path/...` / `:sqs:action/...` / `:dynamodb:action/...` / etc.) | Future PR — requires per-service SDK clients, IAM credential threading, and a per-service compatibility matrix. v1 emulates Lambda non-proxy AWS integrations only. |
| VTL features outside the supported subset (arithmetic outside literal concat, `#macro` / `#parse` / `#include`, range operator, `$velocityCount`, JSONPath filter expressions) | Surface as `VtlEvaluationError` → HTTP 502 + reason body. Hand-roll the missing feature in [src/local/vtl-engine.ts](../src/local/vtl-engine.ts) if a real workload needs it. |
| Throttling / quotas / usage plans / API keys | Never |
| Per-Lambda concurrency above 4 | Future PR if a real workload needs it |

## `run-task` (run an ECS task definition locally)

`cdkl run-task <Stack/TaskDefinitionPath>` is the ECS counterpart of
`cdkl invoke`. It takes an `AWS::ECS::TaskDefinition` defined in a CDK
app and starts every container on the developer's Docker host — no AWS
deploy needed.

Synchronous run of one task: stream every container's stdout/stderr
with a `[<name>]` prefix, propagate the essential container's exit
code. For long-running ECS Services with replicas + restart policy, use
`cdkl start-service` (covered below). Service Connect / Cloud Map
cross-service discovery is provided via the `start-service` Cloud Map
DNS overlay; ALB listener-rule routing (path, host, and the other rule
conditions) is provided by `cdkl start-alb`.

**Requires Docker.** The first run pulls the AWS-published
`amazon/amazon-ecs-local-container-endpoints` sidecar (a small
Go binary maintained by awslabs) plus each container's image. The sidecar tag
is `latest-arm64` when the Docker engine is arm64 (such as on Apple silicon)
and `latest-amd64` otherwise; `--platform` does not change it. Docker pulls
the tag even with `--no-pull` if it is not cached.

### `run-task` target resolution

Same target-syntax rules as `cdkl invoke`:

- CDK display path (`MyStack/MyService/TaskDef`) — preferred
- Stack-qualified logical id (`MyStack:MyServiceTaskDefXYZ1234`)
- Single-stack apps may omit the stack prefix (`MyTaskDef`; [a `cdk.Stage` stack counts](#target-resolution))

Path matching is prefix-based: an L2 path like `MyStack/MyService/TaskDef`
resolves to the synthesized L1 child (`MyStack/MyService/TaskDef/Resource`).

### `run-task` options

| Flag | Default | Behavior |
| --- | --- | --- |
| `--cluster <name>` | `cdkl` | Surfaced as `ECS_CONTAINER_METADATA_URI_V4`'s `Cluster` field and used as the docker network prefix (`<name>-task-<rand>`). |
| `--env-vars <file>` | unset | SAM-shape JSON overlay. Top-level keys are container names; `Parameters` is a global overlay. Same shape as `cdkl invoke --env-vars`. |
| `--container-host <ip>` | `127.0.0.1` | Bind IP for `PortMappings` published ports. Must be a numeric IP — Docker rejects hostnames in `-p <ip>:<port>:<port>`. |
| `--host-port <containerPort=hostPort>` | — | Publish a container port on a specific host port (e.g. `80=8080`); repeatable. Default: host port == container port. Map a privileged container port (< 1024) to a non-privileged host port to avoid macOS Docker Desktop's admin-password prompt. |
| `--assume-task-role [<arn>]` | unset (host creds pass through) | Bare flag uses the task definition's `TaskRoleArn`. Resolves a flat-string ARN directly; for `{Ref: <Role>}` / `{Fn::GetAtt: [<Role>, 'Arn']}` against a same-stack `AWS::IAM::Role`, the deployed role read from the state source (`--from-cfn-stack` or a host-provided extension: the role's recorded ARN, or its name plus the template's literal `Path`); without a state source, cdk-local substitutes the partition and account of the identity the CLI resolved (via STS `GetCallerIdentity`: the `--profile` account when one is selected, otherwise the `--role-arn` role's account when one is given) into `arn:<partition>:iam::<account>:role/<RoleLogicalId>` and warns, since a role CDK names for you is deployed as `<Stack>-<LogicalId>-<suffix>`. Pass an explicit ARN to override. Either way, `sts:AssumeRole` runs once at startup; the resulting creds (valid for one hour) are served by the local metadata sidecar at `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds`. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack and substitute `Ref` / `Fn::ImportValue` / supported `Fn::Sub` / `Fn::Join` in container env vars / secrets / image URIs / `Command` / `EntryPoint` / `HealthCheck.Command` elements with the deployed physical IDs / exports. Bare form uses the CDK stack name; pass an explicit value when the CFn stack name differs. `Fn::GetAtt` is read from the deployed resource through Cloud Control (a resource it cannot read is warn-and-dropped with the cause). See "Env / Secrets substitution" below. |
| `--stack-region <region>` | unset | Region used to construct the CloudFormation client for `--from-cfn-stack`. |
| `--no-pull` | off | Skip `docker pull` for every container image and the metadata sidecar. |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before authenticating against ECR for cross-account / centralized registry pulls. Issues `sts:AssumeRole` via the CLI's resolved credentials (honoring `--profile`) and uses the resulting temp creds for `ecr:GetAuthorizationToken` + `docker pull` on every container whose `Image` resolves to an `<acct>.dkr.ecr.<region>.amazonaws.com/...` URI. Required when the caller's identity does not already have cross-account access to the target repository. Same-account / same-region pulls do not need this flag. No-op when `--no-pull` is set. |
| `--platform <platform>` | inferred from `RuntimePlatform.CpuArchitecture` | `linux/amd64` or `linux/arm64`. Resolved once (`--platform`, else `RuntimePlatform.CpuArchitecture`, else unset) and used for every container's `docker run --platform` AND its image step: the CDK-asset build, the public / ECR pull and an `--image-override` build. When unset, `docker run` takes the host's architecture and a CDK-asset build takes the asset's own `platform` (else the host's). The CDK-asset tag `cdkl-run-task-<hash>-<arch>` carries the build architecture, so `--no-build` never reuses an image built for another one. After upgrading, the first `--no-build` for a task with `RuntimePlatform` misses the old suffix-less tag: drop `--no-build` once. `cdkl-override-*` tags are keyed by the platform too; override images are always rebuilt. A soft `--watch` reload whose platform changed rolls a rebuild instead. |
| `--keep-running` | off | Don't `docker rm -f` user containers on task exit (network + sidecar are still torn down). Use when you want to `docker exec` into a stopped container for post-mortems. |
| `--detach` | off | Start the containers and return without streaming logs or auto-tearing them down. Useful in CI smoke tests; caller manages container lifecycle. |

Plus the standard shared options: `-a/--app`, `-c/--context`, `--profile`,
`--role-arn`, `--region`, `--verbose`, `--output`.

### Networking model

For every task invocation cdk-local:

1. Creates a fresh docker network `cdkl-task-<random>` (or
   `--cluster <name>-task-<random>`) with subnet `169.254.170.0/24` with a task role,
   else `169.254.171.0/24` or the next free `169.254.<N>.0/24` (see below).
2. Starts the AWS-published
   `amazon/amazon-ecs-local-container-endpoints` sidecar
   on the network at `.2` of that subnet (the well-known `169.254.170.2`
   with a task role).
3. Starts every user container on the same network with
   `--network-alias <container-name>` so siblings resolve each other by
   their CFn `ContainerDefinitions[].Name`.
4. Injects per-container env vars: `ECS_CONTAINER_METADATA_URI_V4=http://<sidecar-ip>/v4/<container-name>`
   and (when `--assume-role` / `--assume-task-role` is set) `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds`.
   The sidecar holds the assumed role's credentials and serves them at `/creds`,
   so an AWS SDK in the container runs as the task role. Without a task role,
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

**Concurrent runs.** AWS SDKs read `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`
only from the fixed address `169.254.170.2`, so a run with a task role always
uses `169.254.170.0/24`, and only one run with a task role (`run-task`, or
`start-service` / `start-alb` with `--assume-role`) can be active per host. A
second one fails with an error naming the docker network that holds the subnet.
A `run-task` without a task role never takes `169.254.170.0/24`: it uses
`169.254.171.0/24`, or the next free `169.254.<N>.0/24` when another run holds
that, and its containers' `ECS_CONTAINER_METADATA_URI_V4` follows the sidecar
there.

`awsvpc` network mode is mapped to `bridge` locally with a warn line —
docker cannot emulate ENI-per-task, so the task gets no VPC subnet or
security group, and its traffic leaves through the host network.

### ECR image resolution

`ContainerDefinitions[].Image` is parsed in three tiers:

1. **Public images** — `public.ecr.aws/...`, `docker.io/...`, `nginx:latest`, etc. → plain `docker pull` (subject to `--no-pull`).
2. **Direct ECR URIs** — `<account>.dkr.ecr.<region>.amazonaws.com/<repo>:<tag>` (flat string, no intrinsics) in any partition, or — in the commercial and GovCloud partitions only — the same repository through the FIPS (`dkr.ecr-fips`), dual-stack (`dkr-ecr.<region>.on.aws`) or dual-stack FIPS (`dkr-ecr-fips.<region>.on.aws`) host → `pullEcrImage` (STS check + ECR auth against the host being pulled + `docker pull`). Cross-account / cross-region supported: cdk-local builds the ECR client for the URI's region and (when `--ecr-role-arn <arn>` is passed) issues `sts:AssumeRole` to gain credentials in the target account. Without `--ecr-role-arn`, cdk-local falls through to the caller's credentials (succeeds when an IAM resource policy grants the caller direct cross-account access).
3. **CDK-asset images** (`ContainerImage.fromAsset` / `DockerImageAsset`) → `cdk.out/<stack>.assets.json` lookup → `docker build` via the shared asset helper, tagged `cdkl-run-task-<asset-hash>`.

For `Fn::Sub` / `Fn::GetAtt` shapes pointing at AWS pseudo parameters
or a same-stack ECR repository (the typical
`ContainerImage.fromEcrRepository(repo)` synthesis), two additional
resolution tiers fire **before** the URI is fed to tier 2:

- **Tier 1 — AWS pseudo-parameter substitution (no CFn stack needed)**:
  `${AWS::AccountId}` → STS `GetCallerIdentity` (lazy, cached for the
  run); `${AWS::Region}` → `--region` / `AWS_REGION` /
  `AWS_DEFAULT_REGION`; `${AWS::Partition}` → derived from region
  (`cn-*` → `aws-cn`, `us-gov-*` → `aws-us-gov`, else `aws`);
  `${AWS::URLSuffix}` → matches partition. Substituted URI then routes
  through tier 2.
- **Tier 2 — same-stack ECR Repository reference (CFn stack needed)**:
  when the `Fn::Sub` body contains `${<LogicalId>}` against an
  `AWS::ECR::Repository`, or when the template uses
  `Fn::GetAtt: [<Repo>, 'RepositoryUri']`, cdk-local needs the
  deployed physical repo name. Pass `--from-cfn-stack` (the stack must
  have been deployed via `cdk deploy`); cdk-local calls
  `ListStackResources`, substitutes the physical name, then routes
  through tier 2. Without `--from-cfn-stack`, or when the deployed
  stack has no such repository, the image is a pinned target
  `--image-override` can replace with a local build (issue #847); left
  uncovered, the run stops before any container starts. With no state
  source the error points at both flags; with a deployed stack that has
  no such repository yet, it says so and names the deploy step and
  `--image-override`. The same holds for any other image cdk-local
  cannot resolve (an unparseable `Image`, or a pseudo parameter left
  unresolved because STS failed): a container the override replaces
  does not need its original image to resolve.

### Env / Secrets substitution (`--from-cfn-stack`)

`ContainerDefinitions[].Environment[].Value` and `Secrets[].ValueFrom`
entries are commonly intrinsic-valued in real-world CDK ECS apps —
`table.tableName` synthesizes as `Ref`, `table.tableArn` as
`Fn::GetAtt`, `ecs.Secret.fromSecretsManager(secret)` as `Ref` against
the secret (returns the deployed ARN), `ecs.Secret.fromSsmParameter(p)`
as `Fn::Join` over pseudo parameters + a `Ref` to the parameter, etc.
Without `--from-cfn-stack` these intrinsics are silently dropped and
the developer sees an empty env var or a missing secret.

`cdkl run-task --from-cfn-stack` substitutes every intrinsic-valued
entry against the deployed CloudFormation stack plus AWS pseudo
parameters:

| Intrinsic | Source |
| --- | --- |
| `Ref: <LogicalId>` | `ListStackResources` → `PhysicalResourceId` |
| `Fn::ImportValue: <ExportName>` | `ListExports` (memoized for one substitution pass) |
| `Fn::Sub: '...${X}...${AWS::Region}...'` | recursive substitution against CFn data + pseudo parameters |
| `Fn::Join: [<delim>, [<elements>]]` | recursive substitution of every element, then `Array.join` |
| `Ref: AWS::AccountId` / `AWS::Region` / `AWS::Partition` / `AWS::URLSuffix` | STS `GetCallerIdentity` (lazy, cached) + the resolved region + region-derived partition / URL suffix |
| `Ref: AWS::StackName` | the deployed stack name: the explicit `--from-cfn-stack <name>`, else the stack's synthesized name. `AWS::StackId` is not resolved (dropped with a warning) |

`Fn::GetAtt` in an ECS container's `Environment[].Value`, `Secrets[].ValueFrom`
or `Command` / `EntryPoint` / `HealthCheck.Command` element is read from the
deployed resource through Cloud Control `GetResource` (see "CloudFormation-driven
env recovery" above for the identifier rule and the IAM permissions). A
credential attribute (or a nested stack output) is served off the `docker run`
argv in `Environment`, and refused in a command element and in a volume's
`Host.SourcePath`; as a `Secrets[].ValueFrom` it is used only when it is a
Secrets Manager or SSM parameter ARN. One that cannot be read is dropped with
the cause in its warning.

Per-key best-effort: when a substitution can't be produced (CFn
resource missing, attribute not exposed via CFn, unsupported
intrinsic), the env / secret entry is dropped and a per-key warning
surfaces on the task's warnings line — a dropped env / secret entry never
aborts the run-task invocation (a container command element is the
exception, below). ListStackResources failures (no record, access denied,
throttling) also degrade to warn-and-fall-back rather than hard-fail.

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

A value another stack exports, read through `Fn::ImportValue`, is checked
for the PRODUCER stack's secrets (`run-task`, `start-service` and
`start-alb`; a Lambda or AgentCore env var too, where such a value is passed
value-less). `ListExports` names the stack that exports it, and cdk-local
reads that stack's resources (`ListStackResources`, its nested stacks'
included), its outputs (`DescribeStacks`) and its template (`GetTemplate`).
A value holding one of these is a secret:

- an `AWS::AppSync::ApiKey`'s key (its physical id is the key's ARN);
- an output read from a `NoEcho` parameter;
- an output read from an attribute that is a secret by type
  (`AWS::AppSync::ApiKey.ApiKey`) or by name
  (`AWS::IAM::AccessKey.SecretAccessKey`), through the producer's nested
  stacks and the exports it re-exports from;
- an output read from any custom-resource attribute (`Custom::*`,
  `AWS::CloudFormation::CustomResource`), which may be a secret, as in the
  same-stack check above.

A nested stack's output is judged by what it reads, not by its name (CDK
names a re-exported secret ARN `Outputs.<Path>DbSecret<hash>Ref`). Each
branch of an `Fn::If` is read, so an output whose other branch reads a
secret is judged one too.

Such a value is refused in `Command`, `EntryPoint` or a health-check
command, passed value-less (`-e KEY`) in `Environment`, and dropped as a
`Secrets` `ValueFrom`, with a warning naming no value. A value cdk-local
cannot check is handled the same way (fail closed). That covers a producer
stack it cannot read (grant `cloudformation:ListStackResources`,
`DescribeStacks` and `GetTemplate` on it), a template that is not JSON
(YAML: cdk-local ships no YAML parser), a
re-export whose export name is computed, and an export the producer no
longer declares. One exception: an unchecked `Secrets` `ValueFrom` that
is a well-formed Secrets Manager or SSM parameter ARN is kept, since an
ARN names the secret rather than holding it (it is still refused in an
argv element). Passing the value through `Environment` keeps it
resolving (under `CDK_DOCKER=finch` on macOS / Windows a value-less env var
is refused like a `SecureString` one, see
[finch on macOS and Windows](#finch-on-macos-and-windows)). The check does not cover a secret the producer received as a
plain (not `NoEcho`) parameter, or a key the producer transforms (`Fn::Base64`, `Fn::Select` of `Fn::Split`). A host CLI's own
cross-stack resolver takes part by carrying the optional
`resolveImportJudged` / `resolveGetStackOutputJudged` methods of
`CrossStackResolver`.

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
ARN) hard-fail with the offending container + secret name. The user
fixes their AWS creds / IAM policy and re-runs. (Mirrors the
`cdkl invoke --from-cfn-stack` philosophy: explicit failure beats
silently-empty.)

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

`--keep-running` skips step 2 only. The network + sidecar are still
torn down. Use to `docker exec` into a stopped container post-mortem.

### `run-task` exit codes

- `0` — essential container exited 0.
- N (non-zero) — essential container exited N (cdk-local propagates the code).
- Various cdk-local-side error codes (Docker missing, target not found,
  network creation failed, secret resolution failed, ...) follow the
  global handler's defaults (typically 1).

### `run-task` scope (out of scope, deferred)

| Out of scope | Why |
| --- | --- |
| `AWS::ECS::Service` / `DesiredCount` / `LaunchType` | Use `cdkl start-service` instead |
| Service Connect / Cloud Map | Implemented for `cdkl start-service` via `--add-host` DNS overlay. `cdkl run-task` is single-task by design; cross-service discovery is meaningful only with multiple long-running services, so it stays out of scope here. |
| Auto Scaling / Deployment Strategy | Not meaningful locally |
| Fargate vs EC2 launch-type differences (PID namespace, `awsvpc`-only, ephemeral storage cap) | Local Docker can't enforce these |
| EFS / FSx volumes | Need real AWS NFS / SMB; hard-error with a routing hint |
| ECS Exec | Use `docker exec` directly |
| CloudWatch Logs auto-shipping (`logConfiguration.LogDriver: 'awslogs'`) | stdout/stderr already streamed; skip the driver |
| X-Ray sidecar's AWS-API mocking | Run the daemon explicitly if you need it |
| AWS App Mesh / Envoy fidelity | Not meaningful locally |
| awsvpc / ENI complete fidelity | Map to docker bridge with a warn |

## `start-service` (run an ECS Service locally)

`cdkl start-service <Stack/ServiceLogicalPath>` is the long-running
counterpart of `cdkl run-task`. It locates an `AWS::ECS::Service` in
the synthesized template, chains into the existing `run-task`
machinery once per `DesiredCount` replica (clamped by `--max-tasks`,
default 3), and keeps every replica running until `^C`. Failed
replicas restart per `--restart-policy on-failure | always | none`
with exponential backoff (1s → 30s capped) so a crash-looping container
does not hammer docker. Like a real ALB, which routes to a replacement
target only after its health checks pass, a restarted replica is
published — Cloud Map, the front-door pool, and its Service Connect
aliases unless it publishes a host port — only once its app listens
(the same readiness probe and budget as a `--watch` reload).

Every replica of one CLI invocation joins ONE shared docker network on
`169.254.171.0/24`, with the metadata-endpoint sidecar at
`169.254.171.2`. A concurrent `start-service` / `start-alb` process that
finds that /24 taken walks on to the next free `169.254.<N>.0/24` (see
[src/local/ecs-network.ts](../src/local/ecs-network.ts)
`createSharedSvcNetwork`); its sidecar starts at `169.254.<N>.2` and
every container's `ECS_CONTAINER_METADATA_URI_V4` points at it.

With `--assume-role` / `--assume-task-role`, the shared network uses
`169.254.170.0/24` instead, with the sidecar at `169.254.170.2`: AWS SDKs read
task-role credentials only from that address. The sidecar serves the assumed
role's credentials at `/creds`, and every container gets
`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds`. Without a task role,
`--profile` credentials are mounted as a shared credentials file, and with no
credential flag every container gets the host default chain as `AWS_*` env,
resolved at startup and at each `--watch` rebuild or rolling restart (a
crash restart or soft-reload keeps the keys the replica started with; not
under `--aws-emulator`). One sidecar
holds one set of credentials, so every service in the run must resolve to the SAME task role;
when the bare flag resolves different task roles for different services, the
run fails and names both — pass one role with `--assume-role <arn>`. Only one
run with a task role (this, or a `run-task` with one) can be active per host; a
second fails with an error naming the docker network that holds
`169.254.170.0/24`. The role is assumed once at startup, so its credentials
expire after one hour; restart the run to refresh them.

> **Host-port publishing and multi-replica services.** A
> **single-replica** service publishes its container `PortMappings` to
> the host (`-p <container-host>:<hostPort>:<containerPort>`) so you can
> `curl localhost:<port>` from the host. A **multi-replica** service
> (effective replica count > 1 after the `--max-tasks` clamp) does NOT
> publish host ports: N replicas all map the same container port, so a
> fixed host-port publish would make the 2nd+ replica fail to boot with
> `Bind for 127.0.0.1:<port> failed: port is already allocated`. This
> matches production — real ECS Service Connect / `awsvpc` tasks have
> per-task ENIs and never share a host port. Peers still reach a
> multi-replica service by container IP / network alias on the shared
> docker network; to hit a specific replica from the host, `docker exec`
> into it or read its IP from `docker inspect`.
>
> **macOS privileged ports.** The host port equals the container port by
> default. On macOS, Docker Desktop binds host ports below 1024 through a
> privileged helper (`com.docker.vmnetd`) that prompts for an admin
> password. To avoid the prompt, map the privileged container port to a
> non-privileged host port explicitly with `--host-port` (repeatable),
> e.g. `--host-port 80=8080` — then reach the container at
> `127.0.0.1:8080`. cdk-local never changes the host port silently.

### `start-service` target resolution

Same grammar as `run-task`:

- `Stack/Service/...` (display path) or `Stack:LogicalId` (logical id).
- Single-stack apps may omit the stack prefix ([a `cdk.Stage` stack counts](#target-resolution)).
- The target MUST resolve to an `AWS::ECS::Service`; passing a bare
  TaskDefinition surfaces a clear "use cdkl run-task" hint.

The Service's `TaskDefinition` property MUST be `{Ref:
'<TaskDefLogicalId>'}` referencing a same-stack
`AWS::ECS::TaskDefinition` (the standard CDK shape). Cross-stack
TaskDefinitions and `Fn::ImportValue` shapes are rejected with a clear
error.

### `start-service` options

| Flag | Default | Behavior |
| --- | --- | --- |
| `--cluster <name>` | `cdkl` | Cluster name surfaced to `ECS_CONTAINER_METADATA_URI_V4` and reported in the local task ARN. All replicas attach to one shared `cdkl-svc-<rand>` docker network for the lifetime of the CLI invocation, served by one metadata sidecar at `169.254.<N>.2` (`169.254.170.2` with `--assume-role`). |
| `--max-tasks <n>` | `3` | Hard cap on local replica count regardless of template `DesiredCount`. Local dev machines should not run an unbounded number of containers; raise this for production-shape workloads only when warranted. |
| `--restart-policy <p>` | `on-failure` | Restart-on-exit behavior. `on-failure` restarts only on non-zero exit; `always` restarts on every exit (mirrors ECS Service deployment semantics more closely); `none` shuts the affected replica down and runs the service degraded. |
| `--env-vars <file>` | — | SAM-shape JSON env-var overrides; same format as `run-task`. |
| `--container-host <ip>` | `127.0.0.1` | Host IP to bind published container ports to. Must be a numeric IP. |
| `--host-port <containerPort=hostPort>` | — | Publish a container port on a specific host port (e.g. `80=8080`); repeatable. Default: host port == container port. Map a privileged container port (< 1024) to a non-privileged host port to avoid macOS Docker Desktop's admin-password prompt. Single-replica services only. |
| `--assume-task-role [arn]` | unset | Assume the task definition's TaskRoleArn (or the supplied ARN) and forward STS-issued temp credentials via the metadata sidecar so every replica's containers run with the deployed task role. Same three-form grammar as `run-task`. Every service in the run must resolve to the same role, and only one run with a task role can be active per host (see the shared-network note above). |
| `--ecr-role-arn <arn>` | — | Role ARN to assume before ECR `docker pull` for cross-account / centralized registries. Same shape as `run-task`. |
| `--platform <p>` | inferred | Force `--platform linux/amd64` or `linux/arm64`. |
| `--no-pull` | off | Skip `docker pull` on every container image and the metadata sidecar. |
| `--from-cfn-stack [cfn-stack-name]` | off | Read a deployed CloudFormation stack and substitute `Ref` / `Fn::ImportValue` / supported `Fn::Sub` / `Fn::Join` in container env vars / secrets / image URIs / `Command` / `EntryPoint` / `HealthCheck.Command` elements with the deployed physical IDs / exports. Bare form uses the CDK stack name (per target when multiple `<targets...>` are supplied). `Fn::GetAtt` is read from the deployed resource through Cloud Control (a resource it cannot read is warn-and-dropped with the cause). Same shape as `cdkl run-task --from-cfn-stack`. |
| `--stack-region <region>` | — | Region used to construct the CloudFormation client for `--from-cfn-stack`. |
| `--watch` | off | Hot reload: re-synth + per-replica rolling deploy when the CDK app's source changes. Honors `cdk.json` `watch.include` / `watch.exclude` (mirrors `cdk watch`); `cdk.out/`, `cdk.context.json`, `node_modules`, and `.git` are always excluded so the reload's own re-synth writes never re-trigger it. 500ms debounce. Each replica is rolled one at a time — boot a shadow replica with the new image under a bumped generation suffix, wait for a TCP-ready probe on the container port (default 60s; tunable via `--shadow-ready-timeout`), atomically swap Service-Connect / Cloud Map registrations, then retire the old container — so peer services see zero connection refusals across the reload even on multi-replica services. Synth failures keep the previous replica(s) serving (warn-and-continue, never crashes the emulator). |
| `--no-logs` | off | Disable foreground streaming of each replica container stdout/stderr. By default every booted replica streams its docker logs to the host terminal with a `[svc=<service> r=<replica-index> c=<container>]` prefix, matching `cdkl run-task`'s log surface so application `console.log` calls are visible without a side `docker logs -f`. The streamer follows replicas across `--watch` reloads (both the rebuild rolling primitive and the soft-reload stop + start path). Pass `--no-logs` for multi-replica / multi-service runs whose interleaved log volume is unreadable; `docker logs -f <id>` in a separate terminal stays available. |
| `--shadow-ready-timeout <ms>` | `60000` | Milliseconds the `--watch` rolling primitive waits for a shadow replica's first essential-container port to accept a TCP connection before swapping registrations off the old replica. Default 60s covers realistic prod-shaped Node app cold-starts (TS->JS compile, full `node_modules` graph, framework boot, DB pool init). Bump higher (e.g. `120000`) when the reload log surfaces `TCP probe <ip>:<port> did not accept within <N>ms` — typical for Java / heavy ORM init / `--inspect-brk` attach pauses. Env var: `CDKL_SHADOW_READY_TIMEOUT_MS` (flag wins over env, env wins over default). Issue #265. |

### `start-service --watch` (hot reload)

When `--watch` is set, `cdkl start-service` installs the same
debounced [chokidar](https://github.com/paulmillr/chokidar)-backed
file watcher that `cdkl start-api --watch` uses, rooted at the synth
working directory (where `cdk.json` lives). On a debounced firing
(500ms after the last save) the emulator re-synths, re-resolves every
booted service against the new stacks, and per-target rolls each
replica through the new task definition one at a time. No second
terminal running `cdk watch` / `cdk synth` is needed; an edit to a
container handler or task definition flows through to the next
request without `^C` / re-launch.

Per-replica rolling deploy (Phase 2 of issue #214):

For each replica `i` in the old set:

1. **Boot the shadow.** A fresh "shadow" replica is started with the
   new image under a bumped generation suffix
   (`<service>-svc-<svcLogical>-r<i>-g<gen>` docker network /
   `<service>:r<i>:g<gen>` Cloud Map ownerKey), so the shadow's
   docker / registry names don't collide with the dying old replica's.
2. **TCP-ready probe.** The shadow's first essential-container port
   is checked for a LISTEN socket from inside the container (a
   `docker exec` read of its `/proc/net/tcp`; the host cannot route to
   a container's docker network IP on Docker Desktop), falling back to
   a host-side TCP connect for an image with no `sh`, polled
   every 100ms up to the shadow-ready timeout (default 60s; issue #265
   bumped from 10s after prod-shaped Node apps with non-trivial
   cold-start tripped the lower ceiling on every save). Without this
   gate, the swap could land before the app inside the new image binds
   its listener, causing peer requests routed to the shadow to see
   ECONNREFUSED for the first few hundred ms after the roll. A timeout
   warns + swaps anyway (the dying old replica's image is about to be
   torn down — the shadow's new image is the user's intent). Override
   the budget via `--shadow-ready-timeout <ms>` or the
   `CDKL_SHADOW_READY_TIMEOUT_MS` env var (flag wins over env, env
   wins over the 60s default) when the canonical "TCP probe did not
   accept within" warning surfaces.
3. **Atomic registry swap.** On a multi-replica service the shadow
   boots UNPUBLISHED: no Cloud Map / front-door entry, and — unless
   it publishes a host port, which re-attaching a running container
   would drop — its Service Connect aliases are withheld from
   `docker run`, so no peer resolves it while its app is still
   binding. Once the probe passes, the aliases are attached and the
   shadow is registered under a fresh ownerKey. The old replica's
   registrations are then dropped in one synchronous Map mutation — consumers rebuilding their
   `--add-host` set during the swap window still see at least one
   live endpoint per fqdn.
4. **Retire the old.** The old replica is detached from the shared
   network (its aliases leave Docker's DNS), re-attached by IP only for
   a 1 s drain so requests already aimed at it are answered, and then
   its docker container + network are torn down via the same
   `cleanupEcsRun` path SIGINT uses.

A continuous external probe (e.g. a sidecar curl loop against the
Service Connect DNS alias) observes zero connection refusals across
the roll: at every instant in the swap window at least one live
replica carries the alias.

Synth-failure semantics mirror `start-api --watch`: a failed re-synth
warns and leaves every existing replica on the previous image. A
per-replica boot failure during the roll keeps the OLD replica
serving and surfaces the error so the remaining replicas can still
be rolled.

The watch set honors `cdk.json`'s `watch.include` / `watch.exclude`
globs the same way `start-api --watch` does — see the
[Hot reload (`--watch`)](#hot-reload---watch) section above for the
exact include / exclude / synth-failure semantics; they are
identical here.

Trade-offs (issue #214 follow-ups):

- **No scale-during-watch.** Bumping the service's `DesiredCount`
  (or flipping `--max-tasks`) mid-watch rolls every EXISTING replica
  through the new task definition but does NOT add / remove replicas
  to match the new count. A warn surfaces so the user can `^C` and
  re-launch to apply the new replica count.

**Source-only edits use the bind-mount fast path (Phase 4 of issue #214).**
On a `--watch` reload, the classifier inspects the set of changed paths
and routes the firing through one of two per-replica primitives:

- **Soft-reload (fast path).** When every changed path is a plain
  interpreted-language source file (no Dockerfile, no
  dependency-manifest, no compiled-language source), the runner
  `docker cp`s the freshly-synthed asset directory's contents into
  each replica's WORKDIR and stops + starts the container. No
  `docker build`, no shadow boot, no Cloud Map / front-door pool
  swap: the replica's registrations are drained before the stop and
  re-published under the same owner key once the TCP-ready probe
  passes. On the shared service network the container is also
  detached before the stop, so Docker's DNS stops resolving its
  Service Connect aliases to an app that is shutting down. It is then
  re-attached by IP only for a 1 s drain (the local stand-in for a
  load balancer's deregistration delay), so a request already aimed
  at its old IP is answered rather than left hanging, and it keeps
  that IP across the restart; its aliases come back only after the
  probe passes (or while it is stopped, for a container publishing a
  host port, which a running re-attach would drop). Under a loopback
  AWS endpoint, a container that publishes a host port restarts with
  its aliases in place: the forwarder holding them keeps running, so
  it is not detached (its front-door entry is still drained). Latency is
  dominated by the app's own stop and start time. The reload-log line surfaces the
  verdict as `verdict=soft-reload (...)` and per-replica completion as
  `Soft-reloaded replica r<i> ... restart + TCP-ready probe complete;
  Cloud Map + front-door re-published.` — or, when the probe timed
  out, `... restarted, but the TCP-ready probe timed out; ...`.
- **Rebuild (fallback).** When ANY changed path matches the asset's
  Dockerfile, a recognized dependency manifest
  (`package.json` / `pnpm-lock.yaml` / `requirements.txt` /
  `pyproject.toml` / `go.mod` / `Cargo.toml` / etc.), or a
  compiled-language source (`.go` / `.rs` / `.java` / `.kt` /
  `.scala` / `.cs` / `.swift` / `.c` / `.cpp` / `.zig` / etc.), the
  runner falls through to the Phase 1-3 rolling primitive — `docker
  build` + shadow boot + atomic Cloud Map / front-door pool swap +
  retire-old. The reload-log line surfaces the verdict as
  `verdict=rebuild (...)` naming the trigger.

The classifier defaults to `rebuild` on ANY ambiguity (asset manifest
can't be loaded, unrecognized change). A slow-but-correct reload is
strictly better than a fast-but-stale one — a missed Dockerfile /
dependency edit would leave the running container on the previous
image while the source files said otherwise.

The one ambiguity-default the reload pathway pre-empts is "target
image is not a CDK docker-image asset" (typical under
`--from-cfn-stack` against a service whose CDK source uses
`ContainerImage.fromEcrRepository(repo, tag)`, or a hand-pinned
public-registry image): the rolling primitive would re-pull
byte-identical content from the deployed registry on every save and
surface `Reload complete.` even though nothing in the running
container changed — a silent no-op disguised as success. To avoid
that footgun (issue #234), the reload SKIPS the roll for such
targets with a `Reload skipped for '<target>' (no-op): image pinned
to deployed registry; no local rebuild possible.` log on each
firing, and the same configuration triggers a loud boot-time WARN
per affected target naming the pinned image URI so the user knows
local source edits will not take effect before they spend time
saving files. The boot-time WARN fires on any cold start when an
ECR pin is detected (broadened from `--watch` only in issue #238) —
the user has already signalled they want to run this service
locally, so the hint that the running image is the deployed bytes
is useful regardless. To iterate on local source for an ECR-pinned
service, either pass `--image-override` (see below) to substitute a
local Dockerfile build, or drop `--from-cfn-stack` and switch the
CDK app to `ContainerImage.fromAsset(...)`. Env / Secrets diff
propagation under `--from-cfn-stack` (a watcher firing legitimately
picking up a flipped deployed env value for an ECR-pinned target
without an override) is a follow-up — today the skip is total for
uncovered pinned targets.

### Local build override (`--image-override`)

**Override an ECR pin with a local Dockerfile build (`--image-override`, issue #238).**
`cdkl start-service` and `cdkl start-alb` accept a flag family that
maps a pinned service target to a local `docker build` of a
supplied Dockerfile, so `--from-cfn-stack` keeps wiring real
DynamoDB / Secrets / SSM into the container while the application
image is locally iterable. Under `--watch`, every reload re-runs
`docker build` per covered Dockerfile (issue #262), then rolls each
replica through the rebuild primitive (a target whose re-synthesized
service or image can no longer run is reported and keeps its previous
replicas instead, issue #1065) — a source edit picked up by
the Dockerfile's `COPY` flips the content-addressed tag and the
shadow boots against the freshly-built image. The Stage 1 picker /
Stage 3 boot prompt are NOT re-fired (resolved once at boot); the
orphan validator is NOT re-run (the `ImageOverrideMap` shape is
stable post-boot); a per-target rebuild failure logs a warn and
keeps the OLD replica serving while sibling targets continue
rolling. The reload-skip above only fires for targets that remain
UNCOVERED by the override map.

An image from an `AWS::ECR::Repository` in the SAME stack
(`ContainerImage.fromEcrRepository(repo, tag)` on a repository the
app creates) is a pinned target too, with or without
`--from-cfn-stack`: without deployed state it has no URI to pull, so
`--image-override` is how it runs locally (issue #847). Left
uncovered, the boot stops before any replica starts with the
needs-state error. Seven flags compose:

- `--image-override <svc>=<dockerfile>` (explicit) or
  `<dockerfile>` (picker-form) — repeatable. The picker-form opens
  a `@clack/prompts` multi-select against the still-uncovered
  pinned targets; mix explicit + picker forms freely. `<svc>` (here
  and in the per-service build-input forms below) is the service's
  construct id (`AppService`), its logical id, `Stack:LogicalId`, its
  `ServiceName`, or the full target string; a name shared by two
  pinned targets is refused, so pass the full target there.
- `--image-build-arg KEY=VAL` — global, repeatable. Forwarded to
  every overridden target's `docker build --build-arg`. An empty
  value (`--image-build-arg KEY=`) is accepted and forwarded
  verbatim — the canonical way to unset a Dockerfile `ARG`'s default.
  An empty key (`--image-build-arg =VAL`) is rejected at boot.
- `--image-build-secret id=src` — global, repeatable. Forwarded to
  `docker build --secret id=<id>,src=<src>`; the canonical recipe
  for a Dockerfile that uses
  `RUN --mount=type=secret,id=<id>` (private npm registries / token
  fetches during build).
- `--image-target <stage>` — global. Forwarded to
  `docker build --target=<stage>` for multi-stage builds.
- `--image-context <dir>` — global. The `docker build` context for
  every overridden target (issue #847), for a Dockerfile that lives
  below it — a monorepo whose apps share code
  (`--image-override Api=apps/api/Dockerfile --image-context .`).
  Resolved against the directory you ran `cdkl` from (`~/` expanded);
  a path that is not an existing directory fails the boot. Default:
  the Dockerfile's own directory.
- `--no-interactive-overrides` — suppress the boot prompt + the
  picker-form multi-select. The override map is whatever the
  explicit `--image-override <svc>=<dockerfile>` flags resolved to.
  Useful for CI / scripted invocations.
- `--strict-overrides` — fail fast at boot, before any replica
  starts, when any pinned target remains uncovered after
  `--image-override` + the boot prompt resolve. Off by default; the per-target WARN still fires
  regardless.

When `--no-interactive-overrides` is unset AND the session is a
TTY, the engine walks each still-uncovered pinned target with a
prompt. A one-line intro explaining what the prompt does and how to
opt out (`--no-interactive-overrides`) surfaces once per session
before the first target's prompt — not before every target.

For each target, the engine first scans `cwd` for `Dockerfile` /
`Dockerfile.*` files (depth-limited recursive walk, capped at the
10 most recently modified entries by mtime, skipping
`node_modules` / `.git` / `cdk.out` / `dist` / `.next` / `.cache` /
`build` / `coverage` / `.turbo` / `.vite` at every depth — those
are dirs whose Dockerfiles are build artifacts or vendored
dependencies, not the user's iteration target). When at least one
match is found, the prompt offers them as a `@clack/prompts`
multi-select picker; when none is found, the prompt falls back to
free-text:

```
? Detected pinned image on 'AppService' (123…/repo:4.5.1).
  Override with a local build? [path / N]:
```

Enter a Dockerfile path to override the target. An empty answer,
`n`, or `no` (any case) skips the target — the boot WARN above
still fires for it.

`--image-build-secret id=<src>` resolves a relative `<src>` against
the directory you ran `cdkl` from (not the Dockerfile's parent), so
`./.npmrc` means "the `.npmrc` next to your `cdk.json`" regardless
of where the Dockerfile lives in the tree. A leading `~` / `~/` is
expanded to the running user's home directory before resolution, so
`--image-build-secret npmrc=~/.npmrc` (the POSIX-canonical npm
credentials path) works the same whether the shell pre-expanded it
or not. The same `~/` expansion applies to the
`--image-override <svc>=<dockerfile>` path. Named-user tildes
(`~user/foo`) are passed through literally — Node has no built-in
for resolving an arbitrary username to its home directory.

The override engine builds each covered Dockerfile once at boot,
tagging the resulting image with a deterministic local-only tag
(`cdkl-override-<svcSlug>-<hash>:local` — the `:local` suffix means
a `docker pull` against the tag fails fast, by design). The boot
loop then mutates the resolved task's representative essential
container's image to that tag before `docker run`. Sibling
containers in a multi-container task are unaffected — they go
through the normal CDK-asset / ECR / public-registry resolution.

**Per-service variants (issue #240).** A monorepo whose overridden
services need different build inputs (private vs public npm tokens,
different multi-stage stages, env-specific ARGs) can prefix each
build-input flag with the service name. The per-service form
overrides the global on the same target; the global still applies
to every OTHER overridden target:

- `--image-build-arg <service>:KEY=VAL` — per-service build arg.
  Syntax uses `:` to separate the service prefix from the
  `<key>=<value>` payload (the payload already contains `=`).
- `--image-build-secret <service>:id=src` — per-service build
  secret. Same `<service>:<rest>` convention; the `src` resolves
  to an absolute path against `process.cwd()` as it does for the
  global form.
- `--image-target <service>=<stage>` — per-service target stage.
  Single-token payload, so uses `=` (matches
  `--image-override <service>=<dockerfile>`).
- `--image-context <service>=<dir>` — per-service build context, same
  `=` convention (a global `<dir>` whose name contains `=` must use
  this form).

A per-service flag whose service name is NOT covered by
`--image-override` (or the boot prompt's in-memory injection)
fails the boot with a `LocalStartServiceError` naming the
offending flag(s) — surfacing typo'd service names up-front
instead of silently dropping the value.

```bash
cdkl start-alb --from-cfn-stack \
  --image-override AppService=./services/app/Dockerfile \
  --image-override Reporting=./services/reporting/Dockerfile \
  --image-build-secret AppService:npmrc=./.npmrc-private \
  --image-build-secret Reporting:npmrc=./.npmrc-public \
  --image-target AppService=builder \
  --image-target Reporting=runtime \
  --image-context AppService=.
```


Known fast-path limitations (Phase 4 trade-offs):

- The fast path applies to interpreted-language handlers only. A
  compiled-language source edit always falls through to rebuild
  (copying `main.go` without a recompile inside the container would
  leave the running binary unchanged).
- The runner `docker cp`s into the image's declared `WORKDIR`. A
  Dockerfile that does `COPY . /opt/app/` while leaving `WORKDIR /`
  is not handled correctly — the user-side workaround is to set
  `WORKDIR` to the COPY target. Documented as a known limitation;
  a future opt-out flag may surface if it bites.
- Task-spec changes (env vars, memory limits, mounts, added
  sidecars) declared in CDK construct code that don't touch the
  asset source flip the asset hash to the same value across the
  synth. The classifier detects this and forces the rebuild path so
  the rolling primitive's fresh `docker create` picks up the new
  spec — soft-reload would `docker cp` identical files and restart
  the container with the OLD spec, silently dropping the user's intent.

`cdkl start-alb --watch` (Phase 3 of issue #214) reuses this same
per-replica rolling primitive — every ECS service behind the named
ALB is rolled identically, and the ALB front-door pool entry for the
rolled replica is swapped atomically as part of the same step
(register-new-before-unregister-old, single-assignment Map mutation
on a single JS thread; a continuous external request stream against
the listener port never observes an empty pool). The host front-door
(TLS materials, JWKS cache, Lambda-target RIE containers, listener
sockets) is built once at boot and is NOT recreated on reload — only
the per-replica pool entries rotate. Lambda target groups behind the
ALB are a no-op on `--watch` reload (the warm RIE container keeps
its boot-time image; Lambda hot-reload is the `start-api` path's
concern). The Phase 4 bind-mount fast path also applies under
`start-alb --watch` for the ECS replicas; the front-door pool entries
need no swap on the soft-reload path: they are drained before the
container stops and re-published, with the host port read back, once
the TCP-ready probe passes.

### `start-service` lifecycle

`^C` (SIGINT) and SIGTERM trigger a graceful shutdown across every
replica in parallel — each replica's docker containers + per-replica
network + metadata sidecar are torn down via the same `cleanupEcsRun`
path `run-task` uses. A second `^C` lets that teardown finish; a third
bypasses it and exits immediately (130 / 143 by the signal) so users have an escape hatch when
docker hangs.

### `start-service` scope (deferred follow-ups)

| Deferred | Tracked in / Why |
| --- | --- |
| Local load-balancer emulator (listener + round-robin + ALB listener-rule routing) | Use `cdkl start-alb` instead — it boots the ECS service(s) behind an ALB plus a host-side front-door on each listener port, honoring all six listener-rule conditions, weighted forwards, redirect / fixed-response actions, and authenticate-cognito / authenticate-oidc. `cdkl start-service` on its own stays pure-compute: a single-replica service is reached via its published container ports; any replica is reached via its docker network IP / alias (multi-replica services skip the host-port publish — see the host-port note above). NLB and target-group health checks remain out of scope. |
| Envoy sidecar (L7 routing / retries / circuit breaking / mTLS) | Deferred follow-up — Cloud Map DNS overlay covers ~80% of debugging use cases; the missing 20% requires the AWS-published Envoy image (~120MB / task). DNS-only mode is the default. |
| Rolling deployment strategy (`DeploymentConfiguration.MaximumPercent` etc.) | Follow-up — meaningful only behind `cdkl start-alb`. |
| `HealthCheckGracePeriodSeconds` runtime semantics | Field is parsed and surfaced on `ResolvedEcsService` but not yet acted on. It has no effect behind `cdkl start-alb` either, which does not emulate target-group health checks (the restart policy fires on essential-container exit code, not health-check failure). |

### `awsvpc` network mode

ECS Services on Fargate require `awsvpc`. cdk-local maps `awsvpc` to a
per-task docker bridge network with a startup warn; security groups
are NOT enforced locally and per-task ENIs are not emulated.

## See also

- [Getting started](./getting-started.md)
- [CLI reference](./cli-reference.md)
- [Troubleshooting](./troubleshooting.md)
