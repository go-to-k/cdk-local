# cdk-local (`cdkl`)

[![npm version](https://img.shields.io/npm/v/cdk-local.svg)](https://www.npmjs.com/package/cdk-local)
[![Downloads](https://img.shields.io/npm/dw/cdk-local.svg)](https://www.npmjs.com/package/cdk-local)
[![License: Apache-2.0](https://img.shields.io/npm/l/cdk-local.svg)](./LICENSE)

**Run your CDK-built app locally, no deploy needed — standalone, or kept local while it reaches the real AWS resources and data it depends on, with no `.env` or local copies to maintain.**
A CDK-native alternative to `sam local`, covering Lambda, API Gateway, ECS, ALB, CloudFront, and more of your CDK app's compute.

![cdkl start-api serving a local CDK app's HTTP API; curl in the right pane reaches the local Lambda](assets/cdkl-start-api.gif)

Or drive it all from a browser with `cdkl studio` — pick a target, invoke or serve it, and watch every request, response, and log line land on one live timeline:

![cdkl studio — a local web console: start an API in the per-target composer, compose an HTTP request (method / path / headers / body) against it, Send it, and the inline response plus the captured request and streamed container logs land on a live timeline](assets/cdkl-studio.gif)

## Quick start

Requires **Docker** (running) and **Node.js 22.12 or later**.

```bash
npm install -g cdk-local      # installs the `cdkl` command
cd your-cdk-app               # the directory holding cdk.json
cdkl invoke                   # pick a Lambda from the list, then run it locally
```

**Add `--from-cfn-stack`** to bind to a deployed stack — your handler still runs locally in Docker, but reads and writes against the real AWS the deployed app uses: DynamoDB, S3, Secrets, Cognito, and more (see [Why cdk-local](#why-cdk-local) below).

```bash
cdkl start-api --from-cfn-stack   # local API on real AWS data; JWT verified against the real Cognito User Pool
```

**Prefer a browser?** `cdkl studio` opens a local web console over the same targets — pick one, invoke or serve it, and watch every request, response, and log line on a live timeline.

```bash
cdkl studio                                # open the web console (no target needed)
```

## Why cdk-local

- **Zero-friction local execution** — run standalone with just Docker and your CDK app, no AWS account or deploy needed. Verify the parts of your app that don't touch AWS in seconds — handy as a zero-setup first run, or in CI where no credentials are available:
  - pure handler logic — validation, transforms, branching
  - Lambda authorizers, running in real local containers
  - API Gateway routing and request shaping
- **Iterate against your real deployed stack — including its data.** `--from-cfn-stack` reads the deployed CloudFormation stack and injects its real ARNs and Secret values into the container — **no `.env` file to maintain, no manual ARN copy-paste** — so you stay on the real DynamoDB rows, S3 objects, Cognito users, and Secret values your IAM credentials reach. An offline emulator can fake the API surface, but **you'd still own the cost of seeding it**:
  - dumping real data into a local DB
  - mirroring Secret values into a local secret store
  - re-anonymizing that test data every time the schema changes
  - scripting realistic Cognito test users

## What runs locally

cdk-local runs your **application compute** in Docker, using your CDK app as the source of truth.

It deliberately does NOT emulate AWS managed services: your code reaches DynamoDB / S3 / Secrets Manager / Cognito / SNS / SQS / etc. as **real AWS** through your IAM credentials (or pass `--assume-role <arn>` to assume a different role). Add `--from-cfn-stack` to also bind env vars to a deployed stack's real ARNs and Secret values.

Prefer a local stand-in for some services? `--env-vars` can point the AWS SDK's per-service endpoint at a local AWS-compatible server you run yourself, while everything else stays on real AWS — see [Selective local backends](#selective-local-backends).

The locally executable resources are listed under [Supported resources](#supported-resources).

## Commands

Run every `cdkl` command from your CDK project root (the directory containing `cdk.json`). Every command accepts `--app` to override the source — either a CDK app command (`--app "node bin/app.js"`) or a path to an already-synthesized cloud assembly directory (`--app ./cdk.out`); the latter skips synthesis and runs straight from the existing assembly. Without it, `cdkl` falls back to the `app` field in `cdk.json` (or the `CDKL_APP` env var).

Every command takes its target two ways:

- **Leave it off** and cdk-local lists every matching target for you to pick with the arrow keys — no need to know or type the CDK path (`invoke` / `invoke-agentcore` / `start-agentcore` / `start-web-function` / `start-microvm` / `run-task` / `start-cloudfront` pick one; `start-service` / `start-alb` / `start-api` multi-select).
- **Or name it** — pass the CDK display path (e.g. `cdkl invoke MyStack/Fn`) or a stack-qualified logical ID (`MyStack:Fn1234ABCD`, the SAM-compatible form); single-stack apps may drop the stack prefix. A stack inside a `cdk.Stage` is named by its display path (`cdkl invoke MyStage/Api/Fn`) and counts toward the stack total, so one top-level stack plus a Stage is multi-stack.

![cdkl invoke against a local sample CDK app — standalone, no deploy](assets/cdkl-invoke.gif)

`invoke` runs one Lambda in a real RIE container; the options you reach for most:

```bash
cdkl invoke --event ./event.json             # run with a JSON event payload
cdkl invoke --env-vars ./env.json            # overlay env vars (SAM-shape file)
cdkl invoke --from-cfn-stack                 # bind env to the deployed stack's real values
cdkl invoke --from-cfn-stack --assume-role   # ...and run as its deployed execution role
```

Per-command notes — full capabilities are in [Supported resources](#supported-resources):

- **`start-api`** serves one HTTP server per API; a bare `start-api` in a multi-stack app needs `--all-stacks` or `--stack <name>`.
- **`run-task`** runs one ECS task to completion; declared container ports publish on the host (a privileged port like 80 auto-remaps to a free high port with a WARN, or `--host-port <container>=<host>` pins one).
- **`start-service`** runs the service's replicas with no load balancer; a single-replica run publishes host ports the same way. Both `start-service` and `start-alb` print each host URL in a `Service endpoints:` banner after boot.
- **`start-alb`** stands up the ECS service(s) behind an ALB with full listener-rule routing, auth, and WebSocket proxying ([details](docs/cli-reference.md#cdkl-start-alb-run-an-alb-fronted-service-locally)).
- **`start-cloudfront`** serves the `viewer-request` -> origin -> `viewer-response` pipeline over S3 / Lambda Function URL / Lambda Web Function endpoint origins, running CloudFront Functions and Lambda@Edge locally ([details](docs/cli-reference.md#cdkl-start-cloudfront-serve-a-cloudfront-distribution-locally)).
- **`invoke-agentcore`** runs a Bedrock AgentCore Runtime agent once ([details](docs/cli-reference.md#cdkl-invoke-agentcore-run-bedrock-agentcore-runtime-agents-locally)).
- **`start-agentcore`** serves an AgentCore Runtime warm — one container you hit repeatedly until `^C` ([details](docs/cli-reference.md#cdkl-start-agentcore-serve-an-agentcore-runtimes-http-contract--ws-locally)).
- **`start-web-function`** serves a Lambda Web Function: one revision's code bundle in a container listening on `AWS_LAMBDA_HTTP_ENDPOINT`, on a local port ([details](docs/cli-reference.md#cdkl-start-web-function-serve-a-lambda-web-function-locally)).
- **`start-microvm`** runs Lambda MicroVMs from a `MicrovmImage`: its Dockerfile built once, each MicroVM's lifecycle hooks driven in the cloud's order, each on its own local URL with `X-aws-proxy-port` routing and a suspend / resume / terminate control endpoint ([details](docs/cli-reference.md#cdkl-start-microvm-run-lambda-microvms-locally)).
- **`studio`** opens a local web console over the same targets, no target needed: [Web console — `cdkl studio`](#web-console--cdkl-studio).
- Non-TTY (CI / pipes): every command except a bare `start-api` needs an explicit target.

The full command list:

```bash
cdkl invoke             # Lambda (ZIP or container image)
cdkl run-task           # ECS task, run once
cdkl start-service      # ECS service replicas (no load balancer)
cdkl start-alb          # ECS behind an ALB (front-door per listener)
cdkl start-api          # API Gateway REST v1 / HTTP v2 / WebSocket + Function URLs
cdkl start-cloudfront   # CloudFront: S3 / Function URL / Web Function origins + Functions (static site / SPA / SSR)
cdkl invoke-agentcore   # Bedrock AgentCore Runtime (HTTP / MCP / A2A / AGUI)
cdkl start-agentcore    # serve an AgentCore Runtime warm: HTTP (POST /invocations + /ws) / MCP (POST /mcp) / A2A (POST /), repeatable
cdkl start-web-function # Lambda Web Function: one revision's HTTP server on a local port
cdkl start-microvm      # Lambda MicroVMs: build the image's Dockerfile, run --count MicroVMs with their hooks
cdkl list               # every runnable target, grouped by command (alias: ls)
cdkl studio             # interactive web console over every target
```

Full flags, precedence, and `--from-cfn-stack` resolution: [docs/cli-reference.md](docs/cli-reference.md) and [docs/local-emulation.md](docs/local-emulation.md).

## Web console — `cdkl studio`

`cdkl studio` is a point-and-click front over the same runners — it takes no target and lists them all. Beyond running a target, it gives you what the CLI can't:

- a live timeline where every invocation and captured serve request lands, each with its container logs bound;
- replay — re-open any past row with an edited payload and re-invoke, or re-send a captured serve request.

A served WebSocket endpoint — an API Gateway WebSocket API, or an HTTP / AGUI AgentCore runtime's `/ws` from `start-agentcore` — also gets an interactive WebSocket console (connect / send / receive frames).

```bash
cdkl studio                                  # open the console (launches your browser)
cdkl studio --no-open                        # don't launch a browser; just print the URL
cdkl studio --studio-port 8200               # pin the port (default: auto-assigned)
cdkl studio --from-cfn-stack                 # bind the whole session to the deployed stack
cdkl studio --from-cfn-stack --assume-role   # ...and run every target as its deployed role
cdkl studio --watch                          # serves started from the UI hot-reload on source changes
cdkl studio --stack 'dev/*'                  # scope the displayed target list (multi-stack apps)
```

`--from-cfn-stack` / `--assume-role` / `--watch` are session-global and also editable live from the Session bar — they apply to every invoke / serve you start from the UI. `--aws-emulator` / `--ca-bundle` are forwarded to every child command as well. The standard synth flags (`--app` / `--profile` / `--region` / `-c`) work here too — including `--app ./cdk.out` to open the console straight from a pre-synthesized assembly.

Each target's composer surfaces its per-run options as controls:

- curated controls per kind — a Lambda's `--env-vars` as KEY/VALUE or JSON, ALB `--tls` / `--lb-port` / `--assume-host`, a CloudFront distribution's `--env-vars`, ECS `--max-tasks` / `--host-port`, an AgentCore runtime's `--ws` / `--sigv4` / `--bearer-token`;
- an **All options** panel that renders an editable control (checkbox / input / dropdown) for every other flag the underlying command accepts, with a raw extra-args input as the final escape hatch;
- a Dockerfile picker for an ECS service pinned to a deployed registry (where local edits otherwise don't take effect), rebuilding it from local source.

## Deployed stack binding — `--from-cfn-stack`

`--from-cfn-stack` binds to the deployed CloudFormation stack whose name matches your CDK stack. The bare form resolves the stack name from the target; pass an explicit name only when the deployed CFn stack name differs (e.g. CDK's `stackName` prop was overridden):

```bash
cdkl invoke --from-cfn-stack                            # bare: uses resolved stack name
cdkl invoke --from-cfn-stack MyExplicitCfnName          # explicit when names differ
cdkl invoke --from-cfn-stack --stack-region eu-west-1   # cross-region CFn client
cdkl invoke --from-cfn-stack --assume-role              # auto-assume deployed execution role
```

Substitutes `Ref` / `Fn::ImportValue` / `Fn::GetStackOutput` in env vars with the deployed physical IDs / exports, decrypts `AWS::SSM::Parameter::Value` entries (kept off the `docker run` argv; under `CDK_DOCKER=finch` on macOS / Windows they are refused unless you opt in, see [docs/local-emulation.md#finch-on-macos-and-windows](docs/local-emulation.md#finch-on-macos-and-windows)), and resolves same-stack ECR `ContainerUri` to the deployed image. `Fn::GetAtt` is read from the deployed resource through Cloud Control `GetResource` (needs `cloudformation:GetResource` / `DescribeType` plus the service's read permission), and what that cannot answer in the Lambda's own env is recovered from the deployed function's resolved `Environment.Variables` via `lambda:GetFunctionConfiguration`. Full resolution rules: [docs/cli-reference.md#cloudformation-driven-env-recovery---from-cfn-stack](docs/cli-reference.md#cloudformation-driven-env-recovery---from-cfn-stack).

A CDK-created execution role trusts only its service principal, so `--assume-role` is usually refused with `AccessDenied`; cdk-local then emulates the role with its policies as STS session policies (IAM user credentials need nothing more; other credentials pass `--emulate-role-via <arn>`): [docs/cli-reference.md#a-refused---assume-role-role-permission-emulation](docs/cli-reference.md#a-refused---assume-role-role-permission-emulation).

## Corporate proxy — `HTTPS_PROXY` / `NO_PROXY`

cdk-local routes its own AWS-bound traffic through the standard proxy environment variables: `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`, with `NO_PROXY` exemptions. Lowercase spellings (`https_proxy`, `no_proxy`) are honored too and win over the uppercase ones. With none of them set, nothing changes. Two kinds of request are covered:

- **AWS SDK calls** — `--from-cfn-stack` state reads, `--assume-role` STS, ECR auth, deployed-S3 origins, KeyValueStore reads, credential resolution (SSO included).
- **Plain HTTPS reads that are not SDK calls** — a `fromLayerVersionArn` layer's ZIP download from the presigned URL `GetLayerVersion` hands back, and the JWKS / OIDC discovery documents a JWT authorizer verifies tokens against.

The value of a proxy variable is read strictly:

- A **scheme-less** value takes the scheme of the *request*, not `http:` — `HTTPS_PROXY=proxy.internal:3128` resolves to `https://proxy.internal:3128`, which makes the connection *to the proxy itself* TLS. Both spellings still tunnel with `CONNECT`; what changes is whether that tunnel is wrapped in TLS to the proxy, and a plain HTTP forward proxy cannot answer a TLS handshake. Write `HTTPS_PROXY=http://proxy.internal:3128` unless your proxy really does terminate TLS.
- Only **`http://` and `https://` proxies** are supported. A `socks5://` / `socks4://` value — usually in `ALL_PROXY` — cannot be spoken, so cdk-local connects DIRECT for that request and warns once, naming the scheme. The decision is per request, so a speakable `HTTPS_PROXY` alongside a SOCKS `ALL_PROXY` still tunnels the HTTPS traffic.

`NO_PROXY` matching is stricter than you may expect:

- An entry is an **exact** hostname match unless it starts with `.` or `*`, which make it a suffix match — `NO_PROXY=example.com` does NOT exempt `api.example.com`; `NO_PROXY=.example.com` does.
- The suffix match is on that suffix ALONE: `NO_PROXY=*.example.com` exempts `api.example.com` but NOT the apex `example.com`, which does not end in `.example.com`. List both when you mean the whole domain.
- Entries split on commas AND whitespace; an entry may carry a `:port` (then it applies only to that port); a bare `*` disables proxying entirely. CIDR ranges are not supported.

Against a TLS-terminating (interception) proxy, routing alone is not enough — the proxy re-signs the traffic with its own CA, so also point `NODE_EXTRA_CA_CERTS` at that CA bundle.

A **loopback target is never proxied**, whatever `NO_PROXY` says — a forward proxy has no route back to your own machine, so a JWT authorizer whose issuer is a local IdP keeps working without a `NO_PROXY` entry. Private / RFC 1918 addresses are NOT exempted: a corporate proxy plausibly does reach those, so `NO_PROXY` stays the control there.

Three boundaries: the Docker daemon pulls images through its own egress (configure the daemon's proxy separately); your handler / task code running inside containers reads whatever proxy variables you pass it (e.g. via `--env-vars`) — cdk-local does not inject them; and requests cdk-local makes *as* the emulated service go direct, matching where the deployed service would send them — a REST API `HTTP` / `HTTP_PROXY` integration forwarding to your own backend, and cdk-local's own traffic to the containers on this host.

## Environment variables — `--env-vars`

Every command that runs a container accepts `--env-vars <file>` (`start-cloudfront` applies it to its Lambda Function URL and Web Function endpoint origins; its CloudFront Functions and Lambda@Edge functions have no env vars in AWS), a SAM-shape JSON file that overlays the container's environment — point a Lambda function or ECS container at a different backend for a local run, or supply a value the synthesized template only knows as an intrinsic:

```bash
cdkl invoke --env-vars ./env.json
cdkl start-service --env-vars ./env.json
cdkl start-alb --env-vars ./env.json
cdkl start-cloudfront MyStack/WebDist --env-vars ./env.json
```

```json
{
  "Parameters": { "LOG_LEVEL": "debug" },
  "MyStack/Fn": { "TABLE_ENDPOINT": "http://localhost:8000" },
  "MyStack/Worker": { "WEBHOOK_URL": null },
  "AppContainer": { "DB_HOST": "host.docker.internal", "DB_PORT": "13306" }
}
```

Each top-level JSON key picks which target to overlay:

| Target | Key shape | Notes |
| --- | --- | --- |
| Every target | `Parameters` | Reserved literal; applied first to every container |
| Lambda / AgentCore Runtime | CDK construct path (e.g. `MyStack/Fn`) | From `Metadata['aws:cdk:path']` of the resource; prefix-matched (`MyStack/Fn` also catches `MyStack/Fn/Resource`) |
| Lambda / AgentCore Runtime | CloudFormation logical ID (e.g. `MyStackFn1A2B3C`) | Top-level resource key in the synthesized template; exact match |
| Lambda Web Function (`start-web-function`, a `start-cloudfront` endpoint origin) | The revision's construct path or logical ID | The `AWS::Lambda::WebFunctionRevision` the command runs (for an endpoint origin, the one its weights pick); matched like a Lambda function's keys |
| ECS container | Container Name (e.g. `AppContainer`) | `ContainerDefinitions[].Name` in the synthesized TaskDefinition — explicitly set via the `containerName` option of `taskDef.addContainer(id, { containerName, ... })`, or defaults to the construct id (first arg of `addContainer`) when omitted. The TaskDefinition's CDK path / logical ID is NOT accepted as a key — it would identify the TaskDef but not which container's env block to overlay |

`--env-vars` overlays the env block after the template's literals and any resolved ECS `Secrets[]` have been applied; an ECS secret whose key the file gives is not fetched from AWS at all. A per-target key (from the table above) wins over `Parameters`. A `null` value clears the key — use the JSON literal `null`, not the string `"null"`.

A value can take part or all of itself from cdk-local's own environment with `${NAME}`, so a committed file can name a credential without holding it — `"DB_PASSWORD": "${DB_PASSWORD}"`, `"DATABASE_URL": "postgres://app:${DB_PASSWORD}@host.docker.internal:5432/app"`. A filled value is passed to the container the way a secret is, off the `docker run` command line (except under a name the container client reads itself, such as `HTTPS_PROXY`, which stays on it with a warning), and a reference to a variable that is not set stops the command with an error naming it (never a value). `$${NAME}` passes the literal text `${NAME}`; any other `$` is literal.

CloudFormation dynamic references in a container's env — `{{resolve:secretsmanager:...}}`, `{{resolve:ssm:...}}`, `{{resolve:ssm-secure:...}}` — are resolved with your credentials before the container starts, as CloudFormation resolves them for the deployed resource. A lookup that fails stops the command with an error naming the reference and the IAM permission instead of passing the token through, and an `--env-vars` override of the variable skips the lookup. Rules: [docs/cli-reference.md#environment-variables](docs/cli-reference.md#environment-variables).

`--env-vars` can be combined with `--from-cfn-stack`: the latter resolves intrinsics (`Ref` / `Fn::ImportValue` / `Fn::GetStackOutput` / `Fn::GetAtt`) against the deployed stack first, then `--env-vars` overlays your overrides on top. Running standalone (no `--from-cfn-stack`), env vars whose template value is an intrinsic can't be resolved and are dropped with a warning — `--env-vars` is how you supply a concrete value for them.

When pointing a container at a tunneled VPC resource (e.g. an Aurora cluster reached via a local port forward), use `host.docker.internal` instead of `127.0.0.1` — `127.0.0.1` inside the container is the container itself, not the host where the tunnel listens.

### Selective local backends

The same overlay can redirect the AWS SDK itself. Set the SDK's standard per-service endpoint variables to point individual services at a local AWS-compatible endpoint you run yourself, while every other service stays on real AWS:

```json
{
  "Parameters": {
    "AWS_ENDPOINT_URL_DYNAMODB": "http://host.docker.internal:8000",
    "AWS_ENDPOINT_URL_S3": "http://host.docker.internal:9000"
  }
}
```

DynamoDB and S3 calls resolve to the local endpoint; Secrets Manager, SSM Parameter Store, and everything else have no override, so they hit real AWS through your `--assume-role` / `--from-cfn-stack` credentials. The suffix is the service name uppercased (`DYNAMODB`, `S3`, `SECRETS_MANAGER`, ...); the bare `AWS_ENDPOINT_URL` (no suffix) redirects every service at once, so the per-service form is what makes the split selective. cdk-local only injects these variables — it does not run the endpoint for you; start the local server separately and point the URL at it.

A host NAME such as `host.docker.internal` makes the JavaScript, Java and Go SDKs address S3 virtual-hosted style (`<bucket>.host.docker.internal`); for an S3-compatible endpoint, export `AWS_ENDPOINT_URL_S3=http://127.0.0.1:<port>` in your shell instead and cdk-local forwards it with the URL unchanged (see Local AWS endpoints below). `host.docker.internal` resolves to the host from inside the container — Docker Desktop (macOS / Windows) provides it natively, and on Linux native dockerd `cdkl` adds the `host-gateway` alias for you on the `invoke` / `run-task` / `start-service` / `start-alb` container runs (Docker 20.10+). On an older daemon the alias is skipped; use the Docker bridge address (e.g. `http://172.17.0.1:8000`) or put the local server on the same Docker network.

### Local AWS endpoints

An `AWS_ENDPOINT_URL` / `AWS_ENDPOINT_URL_<SERVICE>` exported in your shell (or a profile's `endpoint_url`) is forwarded to every workload container by default, together with your `AWS_CA_BUNDLE`; a `127.0.0.1` endpoint keeps working inside the container unchanged, TLS verification included. To run a whole command against a local AWS Emulator — cdk-local's own `--from-cfn-stack` reads included, containers given only the emulator's credentials (or a role session the emulator's own STS issued for `--assume-role`, whose policies the emulator then enforces) unless they keep a `"real-aws"` exception (below) — pass `--aws-emulator` (default `https://127.0.0.1:9297`). Rules: [docs/cli-reference.md#aws-endpoints-ca-bundles-and-credentials-inside-containers](docs/cli-reference.md#aws-endpoints-ca-bundles-and-credentials-inside-containers). `--aws-emulator` makes the emulator the target for everything; `"real-aws"` carves out exceptions: set `"AWS_ENDPOINT_URL_<SERVICE>": "real-aws"` in `--env-vars` for each service that must stay on real AWS (an agent with emulated DynamoDB and real Bedrock, for example), and every other service stays on the emulator. The old `"aws-emulator"` value is refused (breaking change): [mixed mode](docs/local-emulation.md#mixed-mode-everything-in-aws-emulator-chosen-services-in-real-aws).

## Hot reload — `--watch`

```bash
cdkl start-api --watch                       # reload API routes on save
cdkl start-service --watch                   # roll ECS replicas on save
cdkl start-alb --watch                       # roll ALB-fronted ECS replicas on save
cdkl start-cloudfront --watch                # reload CloudFront Functions + origins on save
cdkl invoke-agentcore --ws --watch           # reload an open /ws agent session
```

Edit a handler and the next request hits the new code — no server restart. ECS reloads roll replicas one at a time so the service stays available across the reload (an external request stream against the ALB listener port sees zero connection refusals, even on multi-replica services). Synth failures keep the previous replica(s) serving. `start-cloudfront --watch` swaps its CloudFront Functions and origins in place; its Lambda@Edge / Function URL warm containers are boot-time only, so restart to pick up changes to their code. Honors `cdk.json`'s `watch.include` / `watch.exclude` globs, so no separate `cdk watch` process is needed.

Reload classifier (interpreted-language fast path vs Dockerfile rebuild), shadow-replica TCP-probe timeout (`--shadow-ready-timeout`), and per-runtime caveats: [docs/local-emulation.md#hot-reload---watch](docs/local-emulation.md#hot-reload---watch).

## Local build override — `--image-override`

When a service's image is pinned to a deployed registry — `ContainerImage.fromEcrRepository(...)`, typical under `--from-cfn-stack` — `cdkl start-service` / `cdkl start-alb` / `cdkl run-task` run those deployed image bytes locally, so your source edits never take effect, even with `--watch`. `--image-override` rebuilds the image locally with `docker build` instead, so iteration works while real DynamoDB / Secrets / SSM stay wired in. It also covers an image from an ECR repository the same stack creates, which has no URI to pull without deployed state.

Boot in a TTY and the command walks each detected pinned target with an interactive Dockerfile picker:

```bash
cdkl start-alb --from-cfn-stack    # interactive boot prompt for each pinned target
```

Or name them up-front (CI / scripted setups), with build inputs:

```bash
cdkl start-alb --from-cfn-stack \
  --image-override AppService=./services/app/Dockerfile \
  --image-build-arg NODE_ENV=production \
  --image-build-secret npmrc=./.npmrc \
  --image-target builder
```

The build inputs feed the `docker build` that `--image-override` runs, so each one only takes effect on an overridden target:

- **`--image-build-arg KEY=VAL`** — a `docker build --build-arg`, e.g. to flip `NODE_ENV` or pass a base-image tag.
- **`--image-build-secret id=src`** — a `docker build --secret`, the safe way to thread a private-registry `.npmrc`, an SSH key, or any credential a `RUN --mount=type=secret` step consumes (never baked into a layer).
- **`--image-target <stage>`** — a `docker build --target`, to build a specific stage of a multi-stage Dockerfile (e.g. stop at `builder` instead of the production stage).
- **`--image-context <dir>`** — the `docker build` context, for a Dockerfile that lives below it (a monorepo: `--image-override Api=apps/api/Dockerfile --image-context .`). Default: the Dockerfile's directory.

Per-service build inputs (`<svc>:KEY=VAL` for build-arg / build-secret, `<svc>=stage` for target, `<svc>=dir` for context), monorepo recipes, private-registry npmrc threading, `--no-interactive-overrides` / `--strict-overrides`, and the `--watch` rebuild loop: [docs/local-emulation.md#local-build-override---image-override](docs/local-emulation.md#local-build-override---image-override).

## start-service vs start-alb — which one?

Most CDK ECS apps boot multiple replicas behind an ALB. cdk-local exposes each layer separately so you can target the slice you care about:

| Goal | Command | How to reach |
|---|---|---|
| App logic / DB / response shape — hit the handler directly | `cdkl start-service --max-tasks 1 --host-port 80=8080` | `curl http://127.0.0.1:8080/...` |
| ALB routing — listener rules, host-header / path / method, default actions, redirects, fixed-response, weighted forwards, authenticate-cognito / authenticate-oidc | `cdkl start-alb --lb-port 443=8443 --tls` | `curl -H 'Host: api.example.com' https://127.0.0.1:8443/...` |
| Multi-replica rolling-reload + Cloud Map service discovery | `cdkl start-service` (multi-replica default) | Sibling container on the `cdkl-svc-` network |

**Why the extra flags on the simple case?** The template's `DesiredCount` (typically 3 in production) is honored locally by default, but N replicas can't all bind the same host port — so `start-service` skips host publishing for multi-replica runs and the app is reachable only from inside the `cdkl-svc-` docker network. To get the simple `curl http://127.0.0.1:...` access path:

- `--max-tasks 1` clamps the local replica count to 1 without touching your CDK code.
- A privileged declared host port (`< 1024`, e.g. 80) is auto-remapped to a free high host port — with a WARN naming the remap — because macOS Docker Desktop refuses to publish privileged ports and a `< 1024` host port needs root. `--host-port <containerPort>=<hostPort>` pins a specific host port instead.

`start-alb` uses the symmetric `--lb-port <listenerPort>=<hostPort>` for privileged listener ports like 80 / 443, `--assume-host <host>` to route a browser's `Host: localhost` request by a host-header rule written for the production name (the target receives `<host>` as its `Host`), and `--tls` (or `--tls-cert` / `--tls-key`) to terminate TLS locally instead of serving the HTTPS listener over plain HTTP (the default). Full resolution model: [docs/cli-reference.md](docs/cli-reference.md#cdkl-start-alb-run-an-alb-fronted-service-locally).

## Supported resources

| Resource | Local execution |
|----------|-----------------|
| Lambda functions (ZIP, container image, Function URLs) | `invoke` — every current Lambda runtime |
| API Gateway (REST v1, HTTP v2, WebSocket) + Lambda Function URLs | `start-api` |
| ECS task definitions | `run-task` |
| ECS services | `start-service` |
| Cloud Map / Service Connect registry | `start-service` / `start-alb` — service discovery between local replicas |
| ALB-fronted ECS / Lambda services | `start-alb` — HTTP / HTTPS listeners, all six listener-rule conditions, weighted forwards, redirect / fixed-response, mixed ECS + Lambda targets, authenticate-cognito / authenticate-oidc (local Bearer-JWT enforcement), WebSocket Upgrade |
| CloudFront distributions (S3 + Lambda Function URL + Lambda Web Function endpoint origins + CloudFront Functions + Lambda@Edge) | `start-cloudfront` — **CloudFront Functions** (viewer-request / viewer-response) and **Lambda@Edge** (real RIE container, all four event types) over an S3 origin served from **local files** — the **BucketDeployment** source or a `--origin <id>=<dir>` dir — or from **real S3** on demand (`--from-cfn-stack`); plus Lambda Function URL origins, Lambda Web Function endpoint origins (the endpoint's revision run as `start-web-function` runs it), **KeyValueStore** reads, `ResponseHeadersPolicy` CORS / security / custom / remove headers, `--tls`, `--watch` ([details](docs/cli-reference.md#cdkl-start-cloudfront-serve-a-cloudfront-distribution-locally)) |
| Lambda Web Functions (`WebFunction` / `WebFunctionRevision` / `WebFunctionEndpoint`) | `start-web-function` — one revision (the endpoint's highest weight, or `--revision`) from its cdk.out code asset (an `s3assets.Asset`, or an `extract: false` `BucketDeployment` source), `nodejs24.x` |
| Lambda MicroVM images (`MicrovmImage`) | `start-microvm` — the Dockerfile from its cdk.out code asset, `/ready` / `/validate` / `/run` / `/suspend` / `/resume` / `/terminate` hooks, `--count` MicroVMs each with its own URL, port routing and header stripping |
| Bedrock AgentCore Runtime agents | `invoke-agentcore` — single-shot (boot, invoke, tear down); `start-agentcore` — long-running warm serve, one container kept warm to hit repeatedly until `^C` |

Lambda runs on every current AWS Lambda runtime — Node.js (18/20/22/24), Python (3.11–3.14), Ruby (3.2/3.3), Java (8.al2/11/17/21), .NET (6/8), and the OS-only `provided.al2` / `provided.al2023`. The retired `go1.x` runtime is rejected with a pointer to migrate to `provided.al2023`.

## Programmatic use

cdk-local also exports its commands as Commander factories so a host project can embed it into its own CLI, register custom state sources alongside the built-in `--from-cfn-stack`, and rebrand the embedded commands. See [docs/library-mode.md](docs/library-mode.md) for the API and an example.

## License

Apache-2.0
