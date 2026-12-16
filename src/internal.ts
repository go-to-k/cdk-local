/**
 * cdk-local — unstable internal surface (`cdk-local/internal`).
 *
 * Low-level local-execution building blocks re-exported for hosts that
 * shim cdk-local's `src/local/**` modules verbatim (e.g. cdkd). These
 * are pure, dependency-free helpers — intrinsic resolution, parameter
 * mapping, response translation, and container network inspection —
 * that a host re-exports 1:1 instead of carrying its own byte-identical
 * copy. Exposed only as the consuming host's `import` statements require
 * them.
 *
 * NO SEMVER GUARANTEE. These symbols are implementation detail of the
 * `cdkl` CLI and may change or be removed without a major version bump.
 * The stable, semver-covered public API lives at the `cdk-local` main
 * entry (`src/index.ts`); import from there unless you are a shim host.
 */
export { pickRefLogicalId } from './local/intrinsic-utils.js';
export {
  resolveLambdaArnIntrinsic,
  type LambdaArnResolveOutcome,
} from './local/intrinsic-lambda-arn.js';
export {
  resolveServiceIntegrationParameters,
  resolveSelectionExpression,
  type RequestParameterContext,
  type ResolveParametersOutcome,
} from './local/parameter-mapping.js';
export {
  translateLambdaResponse,
  type TranslatedHttpResponse,
} from './local/api-gateway-response.js';
export { getContainerNetworkIp } from './local/docker-inspect.js';

/**
 * `start-api` route-resolution layer, re-exported for hosts that shim
 * cdk-local's `src/local/**` modules verbatim (e.g. cdkd). These turn a
 * synthesized Cloud Assembly into discovered API routes, match an
 * incoming request to a route, and build the API Gateway event shapes —
 * the building blocks the local HTTP server runs on. Exposed only as the
 * consuming host's `import` statements require them.
 */
export {
  discoverRoutes,
  type DiscoveredRoute,
  type RestV1IntegrationConfig,
} from './local/route-discovery.js';
export { matchRoute, type RouteMatchResult } from './local/route-matcher.js';
export {
  buildHttpApiV2Event,
  buildRestV1Event,
  applyAuthorizerOverlay,
  type HttpRequestSnapshot,
  type MatchedRouteContext,
  type AuthorizerEventOverlay,
} from './local/api-gateway-event.js';
export {
  discoverWebSocketApis,
  discoverWebSocketApisOrThrow,
  parseSelectionExpressionPath,
  // Consumed by cdkd / `cdkl studio` to serve a SINGLE WebSocket API:
  // `start-api`'s target subset resolver filters WebSocket APIs by the same
  // id forms it accepts for routes, so a host can pass a WS API's construct
  // path as an explicit target (issue #311).
  webSocketApiMatchesIdentifier,
  filterWebSocketApisByIdentifiers,
  availableWebSocketApiIdentifiers,
  type DiscoveredWebSocketApi,
  type WebSocketRouteEntry,
} from './local/websocket-route-discovery.js';

/**
 * `start-api` authorizer primitives — the TTL-aware authorizer-result
 * cache, Cognito User Pool / JWT verification, and Lambda (TOKEN / REQUEST)
 * authorizer invocation. Exposed only as the consuming host's `import`
 * statements require them.
 */
export {
  createAuthorizerCache,
  type AuthorizerCache,
  type CachedAuthorizerResult,
} from './local/authorizer-cache.js';
export {
  createJwksCache,
  buildCognitoJwksUrl,
  buildJwksUrlFromIssuer,
  verifyCognitoJwt,
  verifyJwtAuthorizer,
  verifyJwtViaDiscovery,
  type JwksCache,
  type DiscoveryJwtAuthorizer,
  type JwtCustomClaim,
  type WarnedAt,
} from './local/cognito-jwt.js';
export {
  buildMethodArn,
  computeRequestIdentityHash,
  evaluateCachedLambdaPolicy,
  invokeRequestAuthorizer,
  invokeTokenAuthorizer,
} from './local/lambda-authorizer.js';

/**
 * `invoke` / `start-api` Lambda env-var resolution — merges template-literal
 * env vars with SAM-shape `--env-vars` overrides (intrinsic-valued entries
 * warn-and-drop unless `--from-*` substituted them upstream). Exposed only as
 * the consuming host's `import` statements require them.
 */
export {
  envVarsExpandedKeys,
  readEnvVarsFileText,
  resolveEnvVars,
  type EnvOverrideFile,
} from './local/env-resolver.js';

/**
 * `start-api` per-API Stage selection — builds the stage map and attaches
 * stage context (populating `event.stageVariables`) to discovered routes.
 */
export { attachStageContext, buildStageMap, type ResolvedStage } from './local/stage-resolver.js';

/**
 * `start-service` in-process Cloud Map service registry — peers reach each
 * other by IP / network alias on the shared service network without docker
 * `network connect` choreography. `RegistrationHandle` is the handle returned
 * by `register()` for symmetric unregister; a still-local host sibling (e.g.
 * the service runner) imports it as a type alongside the class.
 */
export { CloudMapRegistry, type RegistrationHandle } from './local/cloud-map-registry.js';

/**
 * `invoke` / `start-api` Lambda runtime → ECR base-image + source-file
 * extension + in-container code-mount-path resolution. Exposed only as the
 * consuming host's `import` statements require them (the host's runtime-image
 * shim re-exports exactly these three).
 */
export {
  resolveRuntimeCodeMountPath,
  resolveRuntimeFileExtension,
  resolveRuntimeImage,
} from './local/runtime-image.js';

/**
 * `start-api` WebSocket API event-shape builders — synthesize the
 * `$connect` / `$disconnect` / message Lambda event payloads for a local
 * WebSocket handshake.
 */
export {
  buildConnectEvent,
  buildDisconnectEvent,
  buildMessageEvent,
  type WebSocketHandshakeSnapshot,
  type WebSocketLambdaEvent,
} from './local/websocket-event.js';

/**
 * `start-api` WebSocket `@connections` management API — in-process
 * connection registry + the local management-endpoint HTTP handler
 * (POST / GET / DELETE `/@connections/{connectionId}`).
 */
export {
  ConnectionRegistry,
  type ConnectionRegistryEntry,
  buildMgmtEndpointEnvUrl,
  handleConnectionsRequest,
  parseConnectionsPath,
} from './local/websocket-mgmt-api.js';

/**
 * `start-api` WebSocket frame-body codec — converts a ws-emitted message
 * buffer into the AWS-canonical `{ body, isBase64Encoded }` shape (text
 * frames pass through as UTF-8, binary frames are base64-encoded). Exposed
 * only as the consuming host's `import` statements require it.
 */
export { bufferToBody } from './local/websocket-body.js';

/**
 * `start-api` Docker host-gateway version probe — gates the
 * `--add-host=...:host-gateway` mapping WebSocket Lambda containers need to
 * reach the host server on Linux native dockerd. Exposed only as the
 * consuming host's `import` statements require them.
 *
 * `resolveHostGatewayExtraHosts` is the memoized, never-throwing resolver a
 * host CLI wrapping the `invoke` / `run-task` / ECS-serve container runs
 * reuses to inject `host.docker.internal` reachability (best-effort: `[]`
 * on a pre-20.10 / unavailable daemon).
 */
export {
  HOST_GATEWAY_MIN_VERSION,
  probeHostGatewaySupport,
  resolveHostGatewayExtraHosts,
  HOST_DOCKER_INTERNAL_GATEWAY,
} from './local/docker-version.js';

/**
 * `start-api` API-server grouping — splits a flat discovered-route list into
 * one group per local HTTP server (one per RestApi / HTTP API / Function URL),
 * filters the route list to a single API (`filterRoutesByApiIdentifier`) or to
 * the UNION of several identifiers (`filterRoutesByApiIdentifiers`, the
 * variadic `start-api <target...>` subset shape). Exposed only as the
 * consuming host's `import` statements require them.
 */
export {
  availableApiIdentifiers,
  filterRoutesByApiIdentifier,
  filterRoutesByApiIdentifiers,
  groupRoutesByServer,
  type ApiServerGroup,
} from './local/api-server-grouping.js';

/**
 * `start-api` target-subset resolver — the pure core behind the variadic
 * `start-api <target...>` path. Filters routes to the union of the supplied
 * identifiers (throwing on a bare logical id in a multi-stack app or an empty
 * union) and reports the identifiers that matched nothing for one-shot
 * "ignored" warnings. Exposed for host CLIs that drive the subset selection
 * themselves.
 */
export { resolveApiTargetSubset, type ApiTargetSubset } from './cli/commands/local-start-api.js';

/**
 * `invoke` / `start-api` literal-ARN Lambda Layer materializer — downloads a
 * layer version's ZIP (optionally via an assumed role), unzips it to a host
 * tmpdir, and returns the path for `/opt` bind-mounting alongside same-stack
 * layers. Exposed only as the consuming host's `import` statement requires it.
 */
export { materializeLayerFromArn } from './local/layer-arn-materializer.js';

/**
 * `start-api` CORS handling — parses CFn `CorsConfiguration` (and the CloudFront
 * distribution chain) into a per-API CORS config and answers OPTIONS preflight
 * for HTTP API v2. `isFunctionUrlOacFronted` reports whether a Function URL is
 * fronted by a CloudFront Origin Access Control distribution (the AWS_IAM
 * authorizer relaxes SigV4 verification for such routes). Exposed only as the
 * consuming host's `import` statements require them.
 */
export {
  applyCorsResponseHeaders,
  buildCorsConfigByApiId,
  buildCorsConfigFromCloudFrontChain,
  isFunctionUrlOacFronted,
  matchPreflight,
  type CorsConfig,
} from './local/cors-handler.js';

/**
 * `invoke` / `start-api` / `run-task` container-image intrinsic resolver —
 * resolves the canonical CDK 2.x `Fn::Join` shape for ECR image URIs
 * (`lambda.DockerImageCode.fromEcr` / ECS `ContainerImage.fromEcrRepository`)
 * and the same-stack ECR `Fn::GetAtt` Arn / RepositoryUri synthesis. Exposed
 * only as the consuming host's `import` statements require them.
 */
export {
  derivePseudoParametersFromRegion,
  formatSameStackRepoGap,
  formatStateRemedy,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
  type ImageResolutionContext,
} from './local/intrinsic-image.js';

/**
 * `start-api` local HTTP server — boots the per-API Node HTTP(S) server that
 * routes requests to Lambda / VTL integrations, and reads the optional mTLS
 * client-cert materials off disk. `ServerState` / `StartedApiServer` /
 * `MtlsServerConfig` are the server-lifecycle types. Exposed only as the
 * consuming host's `import` statements require them.
 */
export {
  startApiServer,
  readMtlsMaterialsFromDisk,
  type ServerState,
  type StartedApiServer,
  type MtlsServerConfig,
} from './local/http-server.js';

/**
 * `start-api` authorizer wiring — attaches the discovered authorizers (Lambda
 * TOKEN / REQUEST, Cognito JWT, AWS_IAM SigV4) to the route list. `AuthorizerInfo`
 * is the per-route resolved-authorizer descriptor; `RouteWithAuth` is a route
 * paired with its authorizer. `resolveJwtAuthorizerIntrinsics` resolves an HTTP
 * v2 JWT authorizer's intrinsic Issuer / Audience (#1001) and a REST v1 Cognito
 * authorizer's intrinsic ProviderARNs (#1010) once the host's state source has
 * loaded, warning per route for what stays unresolved; a host that attaches
 * authorizers must call it (with no state, `() => undefined`) or those
 * routes serve their placeholder without a warning; it must also call
 * `warnUnenforcedRouteAuthSettings` on the served routes, which warns per route
 * for the auth settings `start-api` does not enforce (#1010). Exposed only as the consuming host's `import`
 * statements require them.
 */
export {
  attachAuthorizers,
  resolveJwtAuthorizerIntrinsics,
  warnUnenforcedRouteAuthSettings,
  type AuthorizerInfo,
  type RouteWithAuth,
} from './local/authorizer-resolver.js';

/**
 * `start-api` AWS_IAM SigV4 verification — the default local-credential loader
 * the verifier reproduces signing keys from. `CredentialsLoader` is the loader
 * factory signature a host can override. Exposed only as the consuming host's
 * `import` statements require them.
 */
export { defaultCredentialsLoader, type CredentialsLoader } from './local/sigv4-verify.js';

/**
 * Rendering an AWS SDK failure into a DEFAULT-level line a third party can
 * read (issues #564, #570, #579).
 *
 * Host-side use case: a host CLI that wraps these command factories prints
 * into the same stream cdk-local does, and a host that mirrors that stream
 * anywhere a third party can read it (a served log panel, a captured build
 * log) inherits the same question cdk-local answered here — an AWS SDK
 * error's `message` is not the CLI's to vouch for. Reuse these rather than
 * arriving at a second spelling of the policy:
 *
 * - `describeAwsFailureForWarn(err, operation)` for a `catch` around an SDK
 *   CALL, where a modeled service exception's message is the diagnosis and
 *   must survive: it keeps that message (flattened to one line and length-
 *   capped) and withholds everything else to a clamped class name plus a
 *   character count, emitting the full text at `debug` itself. An optional
 *   third `scrub(text)` rewrites the raw message (and the clamped name / code)
 *   before any of that, for a value the caller must keep off every line.
 * - `describeCredentialLoadFailure(err)` for a `catch` around credential
 *   RESOLUTION only, where nothing actionable is lost by withholding all of
 *   it; the caller emits its own `debug` line.
 *
 * Which one a site wants is decided on the two axes issue #570 named, and
 * issue #579 applied to the rest of the codebase — LEVEL (is the line
 * default-level, and does it reach somewhere a third party reads?) and
 * RECONSTRUCTION (does the `catch` see only the credential chain, or also a
 * service RESPONSE whose message is the diagnosis?). #579 also showed the
 * axes are not log-specific: the widest reader in the sweep was an HTTP
 * RESPONSE BODY (`httpv2-service-integration.ts`), not a log line at all. A
 * `catch` around a purely LOCAL operation — an unzip, a file read, a docker
 * invocation — has neither population and wants neither helper.
 *
 * TWO OBLIGATIONS on the caller, both learned from #579 rather than assumed:
 *
 * - Call it ONCE per failure. It EMITS the `debug` line carrying the withheld
 *   text, so rendering the same error twice prints that line twice.
 * - Re-raise the host's OWN throws before this sees them. The policy is
 *   defined positively — anything that is not a parsed service response is
 *   withheld — so a `catch` that also catches the caller's own
 *   `throw new Error('...')` will withhold text the caller wrote itself. Give
 *   those an identifiable class and re-raise it above the relay.
 *
 * The primitives underneath (the name clamp, the service-exception test, the
 * message sanitizer) are deliberately NOT exported: a host reusing the policy
 * wants the decision, and a host reassembling it from parts would be free to
 * reassemble it wrongly.
 */
export {
  describeAwsFailureForWarn,
  describeCredentialLoadFailure,
} from './local/credential-error.js';

/**
 * `start-service` Cloud Map service-discovery index — parses the
 * `AWS::ServiceDiscovery::PrivateDnsNamespace` / `::Service` resources in a
 * synthesized stack into the namespace / service lookup maps the local ECS
 * service runner resolves peers against. Exposed only as the consuming host's
 * `import` statements require them.
 */
export { buildCloudMapIndex, type CloudMapIndex } from './local/cloud-map-resolver.js';

/**
 * `run-task` / `start-service` ECS target-resolution error. Exposed so a
 * consuming host that shims `cloud-map-resolver` (which throws it) can re-export
 * the SAME class identity from its still-local ECS engine modules — otherwise a
 * host-side `instanceof` / `toThrow(EcsTaskResolutionError)` against the shimmed
 * resolver's throw would compare two distinct class objects and fail.
 */
export { EcsTaskResolutionError } from './local/ecs-task-resolver.js';

/**
 * Issue #847 — refuse a resolved ECS task whose container image is still an
 * unresolvable same-stack ECR repository (`ResolvedEcsImage` kind
 * `same-stack-ecr`) that no `--image-override` covers. A host that resolves a
 * task / service itself and runs it through `runEcsTask` calls this after its
 * own override pass, so the needs-state error lands before any network or
 * container exists (the runner otherwise refuses the image at prepare time).
 */
export { assertEcsTaskImagesResolvable } from './local/ecs-task-resolver.js';

/**
 * Issue #961 — refuse a resolved ECS task whose container `Command` /
 * `EntryPoint` / `HealthCheck.Command` still carries an element that did not
 * resolve against deployed state (`ResolvedEcsContainer.unresolvedCommandElements`).
 * A host that resolves a task / service itself calls this after its
 * cross-stack post-pass, before any credential or container work; the runner
 * also refuses such a task before it touches docker.
 */
export { assertEcsTaskCommandsResolved } from './local/ecs-task-resolver.js';

/**
 * Issue #962 — true when a template value is, or nests at any depth (inside
 * `Fn::Join` / `Fn::Sub` / ...), an `Fn::ImportValue` / `Fn::GetStackOutput`.
 * `substituteAgainstStateAsync` resolves both shapes through a
 * `crossStackResolver`, so a host deciding whether to build one gates on this
 * rather than on a top-level check.
 */
export { containsCrossStackIntrinsic } from './local/state-resolver.js';

/**
 * Fills the env keys static substitution left unresolved (e.g. a
 * `Fn::GetAtt` under `--from-cfn-stack`) from a deployed function's
 * `Environment.Variables` (`LocalStateProvider.resolveDeployedFunctionEnv`),
 * as `local invoke` / `local start-api` do. A host with its own copy of those
 * commands calls it the same way, and keeps a filled key that
 * `deployedFillMayBeSecret` flags off the `docker run` argv.
 */
export { applyDeployedEnvFallback } from './local/state-resolver.js';

/**
 * The `--from-cfn-stack` `Fn::GetAtt` read-back (go-to-k/cdk-local#1063,
 * #1072): a host with its own copy of `local invoke` / `local start-api` /
 * `local invoke-agentcore` / `local run-task` (cdkd) calls these where
 * cdk-local's commands do, so an attribute the record did not capture is read
 * from the deployed resource instead of dropped. The contract, at every call:
 *
 * - call AFTER `provider.load()` and BEFORE `provider.dispose()`, passing that
 *   load's `resources` and the SAME provider (in mixed mode, the workload's
 *   own provider: the read goes to the side that owns the record);
 * - substitute the values passed in against the RETURNED map (a copy; the
 *   loaded map is never mutated), and only those values: keep the loaded map
 *   for any other reader whose result can be printed (cdk-local's `start-api`
 *   keeps it for authorizer settings);
 * - `prefetchStateAttributes` reads exactly the `values` passed, so the
 *   caller removes the env keys an `--env-vars` override replaces before
 *   collecting them (cdk-local's `invoke` / `invoke-agentcore` do; its
 *   `start-api` collects every key, which costs only an extra read). The ECS
 *   form has no exclusion: it reads every container value, and an overridden
 *   key costs only an extra read;
 * - call it BEFORE `applyDeployedEnvFallback`: the template's expression,
 *   read back, wins over the deployed function's copy;
 * - a read-back value is an ordinary record attribute to the substituter: it
 *   still goes through the caller's sensitivity classification downstream
 *   (the audit's `sensitiveKeys` carried into the container env, never onto
 *   the `docker run` argv), exactly as a captured attribute does.
 *
 * Nothing throws; a failed read leaves the attribute absent and the
 * substituter's drop warning names the cause. A provider without
 * `resolveAttribute` (`--from-state`) returns the map unchanged, with no AWS
 * call.
 */
export { prefetchStateAttributes } from './local/state-attribute-readback.js';
/**
 * ECS form of {@link prefetchStateAttributes}: collects the values a task's
 * containers substitute (`Environment`, `Secrets[].ValueFrom`, argv elements
 * except those reading a secret-capable attribute, which are refused anyway).
 * Scope the shared state with `sharedEcsPrefetchScope(stack, target)`; a
 * mixed-mode container group routed apart reads through its own provider with
 * `{ taskDefinitions: ecsTargetTaskDefinitions(target, stack), container }`
 * naming that group's containers.
 */
export {
  ecsTargetTaskDefinitions,
  prefetchEcsStateAttributes,
  type EcsPrefetchScope,
} from './local/ecs-task-resolver.js';
export { sharedEcsPrefetchScope } from './cli/commands/ecs-service-emulator.js';

/**
 * `invoke-agentcore` Bedrock AgentCore Runtime resolution + protocol clients.
 * `resolveAgentCoreTarget` maps a target argument to a runnable container
 * runtime; `waitForAgentCorePing` / `invokeAgentCore` speak the HTTP
 * `GET /ping` + `POST /invocations` contract; `mcpInvokeOnce` speaks the MCP
 * Streamable-HTTP `POST /mcp` contract. Exposed only as the consuming host's
 * `import` statements require them.
 */
export {
  resolveAgentCoreTarget,
  pickAgentCoreCandidateStack,
  AgentCoreResolutionError,
  AGENTCORE_RUNTIME_TYPE,
  AGENTCORE_HTTP_PROTOCOL,
  AGENTCORE_MCP_PROTOCOL,
  AGENTCORE_A2A_PROTOCOL,
  AGENTCORE_AGUI_PROTOCOL,
  type ResolvedAgentCoreRuntime,
  type AgentCoreJwtAuthorizer,
  type AgentCoreCustomClaim,
  type AgentCoreCodeArtifact,
} from './local/agentcore-resolver.js';
export {
  buildAgentCoreCodeImage,
  renderCodeDockerfile,
  toCmdArgv,
  computeCodeImageTag,
  SUPPORTED_CODE_RUNTIMES,
  type BuildAgentCoreCodeImageOptions,
} from './local/agentcore-code-build.js';
export {
  waitForAgentCorePing,
  waitForAgentCoreHttpReady,
  invokeAgentCore,
  AGENTCORE_SESSION_ID_HEADER,
  type AgentCoreInvokeResult,
  type InvokeAgentCoreOptions,
} from './local/agentcore-client.js';
export {
  mcpInvokeOnce,
  parseSseForJsonRpc,
  MCP_CONTAINER_PORT,
  MCP_PATH,
  MCP_PROTOCOL_VERSION,
  type McpInvokeResult,
  type McpInvokeOptions,
  type McpJsonRpcRequest,
} from './local/agentcore-mcp-client.js';
export {
  invokeAgentCoreWs,
  bridgeAgentCoreWs,
  type InvokeAgentCoreWsOptions,
  type AgentCoreWsResult,
  type BridgeAgentCoreWsOptions,
  type AgentCoreWsBridgeHandle,
} from './local/agentcore-ws-client.js';
export {
  startAgentCoreWsBridge,
  attachAgentCoreWsBridge,
  type AgentCoreWsBridgeServerConfig,
  type RunningAgentCoreWsBridge,
  type AttachedAgentCoreWsBridge,
} from './local/agentcore-ws-bridge.js';
export {
  startAgentCoreHttpServer,
  type AgentCoreHttpServerConfig,
  type AgentCoreServeRoute,
  type AgentCoreServeSignRequest,
  type RunningAgentCoreHttpServer,
} from './local/agentcore-http-server.js';
// Per-request inbound-JWT gate for a host CLI's `start-agentcore` warm serve
// (issue #454) — consumed by cdkd's `local start-agentcore` provider to verify
// the caller's token against the runtime's customJwtAuthorizer per request.
export {
  buildAgentCoreServeAuthCheck,
  selectServeInboundAuth,
  type AgentCoreServeAuthCheck,
  type AgentCoreServeAuthResult,
  type BuildAgentCoreServeAuthCheckOptions,
  type ServeInboundAuthPlan,
} from './local/agentcore-serve-auth.js';
export {
  a2aInvokeOnce,
  A2A_CONTAINER_PORT,
  A2A_PATH,
  type A2aInvokeResult,
  type A2aInvokeOptions,
  type A2aJsonRpcRequest,
} from './local/agentcore-a2a-client.js';
export {
  downloadAndExtractS3Bundle,
  type S3BundleLocation,
  type S3BundleCredentials,
  type DownloadS3BundleOptions,
  type ExtractedS3Bundle,
} from './local/agentcore-s3-bundle.js';
export {
  signAgentCoreInvocation,
  AGENTCORE_SIGV4_SERVICE,
  type SigV4Credentials,
  type SignAgentCoreInvocationOptions,
  type SignedAgentCoreHeaders,
} from './local/agentcore-sigv4-sign.js';

/**
 * `start-api` REST API v1 `IntegrationResponses[]` selection — picks the
 * matching integration response by `SelectionPattern` regex, evaluates
 * `ResponseParameters` header mappings, and selects the response template by
 * `Accept`. Exposed only as the consuming host's `import` statements require
 * them.
 */
export {
  evaluateResponseParameters,
  pickResponseTemplate,
  selectIntegrationResponse,
  tryParseStatus,
  type IntegrationResponseEntry,
} from './local/integration-response-selector.js';

/**
 * `start-api` VTL evaluation error. Exposed so a consuming host that shims
 * `integration-response-selector` (which throws it) can re-export the SAME
 * class identity from its still-local `vtl-engine` — otherwise a host-side
 * `instanceof VtlEvaluationError` (e.g. the REST v1 dispatcher's catch) against
 * the shimmed selector's throw would compare two distinct class objects and
 * fail.
 */
export { VtlEvaluationError } from './local/vtl-engine.js';

/**
 * `invoke` local container-Lambda build — `buildContainerImage` builds a
 * `DockerImageCode.fromImageAsset` Lambda image locally (via the shared docker
 * build helper) and `architectureToPlatform` maps the Lambda architecture to a
 * `--platform` value. Exposed only as the consuming host's `import` statements
 * require them.
 */
export {
  buildContainerImage,
  architectureToPlatform,
  type BuildContainerImageOptions,
} from './local/docker-image-builder.js';

/**
 * `invoke` local container-Lambda build error. Exposed so a consuming host that
 * shims `docker-image-builder` can catch it at the shim boundary and re-throw
 * its OWN error class — the host's error base differs
 * from cdk-local's `CdkLocalError`, so the host's top-level error handler /
 * `instanceof` checks need the host's class identity, which a boundary
 * translation in the shim provides.
 */
export { LocalInvokeBuildError } from './utils/error-handler.js';

/**
 * `start-api --watch` source-tree file watcher + the watch-target predicates
 * and `cdk.json` `watch` config resolution. `createFileWatcher` debounces
 * chokidar events; `createWatchPredicates` derives the watch root + the
 * `ignored` / `shouldTrigger` filters that exclude `cdk.out` / `node_modules` /
 * `.git` and honor `cdk.json` `watch.include` / `watch.exclude`;
 * `resolveWatchConfig` reads that block from the cwd's `cdk.json`. Exposed so a
 * consuming host whose `start-api` command adopts the watch-source model can
 * wire its watcher to the app SOURCE tree (re-synth on edit) the same way.
 */
export {
  createFileWatcher,
  type FileWatcher,
  type FileWatcherOptions,
} from './local/file-watcher.js';

/**
 * Phase 4 of issue #214 — `cdkl start-service --watch` / `cdkl start-alb
 * --watch` source-change classifier. Takes the chokidar-reported set of
 * paths that fired in one debounce window plus a per-target asset
 * context (post-synth asset hash + staged source directory + Dockerfile
 * basename) and returns a verdict the rolling-reload pathway dispatches
 * on: `'rebuild'` runs the Phase 2/3 shadow-boot rolling primitive,
 * `'soft-reload'` runs the Phase 4 `docker cp` + container restart
 * bind-mount fast path. Defaults to `'rebuild'` on any ambiguity —
 * slow-but-correct is strictly better than fast-but-stale. Pure +
 * synchronous; exposed so a consuming host that wraps the engine can
 * re-use the same classification rules instead of re-implementing them.
 */
export {
  classifySourceChange,
  type ReloadAssetContext,
  type ReloadVerdict,
} from './local/source-change-classifier.js';

/**
 * Phase 4 of issue #214 — completion-log suffix the soft-reload
 * primitive emits after the per-replica `Soft-reloaded replica r<i>
 * (gen <g>): ` prefix. Exposed so host CLIs (cdkd) that wrap
 * `runEcsServiceEmulator` and own their own integ scripts can grep
 * against the canonical constant instead of hand-copying the
 * wording. A future re-wording of the runner's emit stays detectable
 * via the symbol import.
 */
export { SOFT_RELOAD_COMPLETION_LOG_SUFFIX } from './local/ecs-service-runner.js';

/**
 * Issue #265 — shadow-replica TCP-ready probe budget for the
 * `--watch` rolling primitive. Host CLIs (cdkd) that wrap
 * `runEcsServiceEmulator` and expose their own `--shadow-ready-timeout`
 * flag / `${envPrefix}_SHADOW_READY_TIMEOUT_MS` env var resolve
 * precedence locally and then call {@link setShadowReadyTimeoutMs}
 * to stamp the value onto the runner before booting. The
 * {@link DEFAULT_SHADOW_READY_TIMEOUT_MS} constant is the canonical
 * fallback when neither flag nor env is supplied.
 */
export {
  DEFAULT_SHADOW_READY_TIMEOUT_MS,
  setShadowReadyTimeoutMs,
} from './local/ecs-service-runner.js';
export { createWatchPredicates, type WatchPredicates } from './cli/commands/local-start-api.js';

/**
 * Issue #234 — per-target image-kind classifier the
 * `cdkl start-service --watch` / `cdkl start-alb --watch` reload
 * pathway consults to detect "the deployed image is pinned to a
 * registry, so a local source edit can't possibly take effect"
 * upfront (boot-time WARN) and to skip a no-op rolling primitive on
 * each reload firing. Host CLIs (cdkd) that wrap
 * `runEcsServiceEmulator` reuse the same helpers so their `--watch`
 * UX matches cdk-local's instead of silently inheriting the
 * "Reload complete." disguised-no-op symptom.
 */
export {
  isLocalCdkAssetImage,
  describePinnedImageUri,
  listPinnedTargets,
  imageOverrideKeyAliases,
  type PinnedTargetEntry,
} from './local/image-pin-detector.js';
export { resolveWatchConfig, type CdkWatchConfig } from './cli/config-loader.js';

/**
 * Target picker — interactive `clack`-backed selector for an omitted positional
 * target. `resolveSingleTarget` returns the user-provided value as-is, prompts
 * in a TTY when omitted, or calls `onMissing()` (the command's required-arg
 * error) when no TTY is available. Exposed for hosts that own their command
 * tree but want cdk-local's picker UX for missing targets — e.g. cdkd's
 * `local-invoke-agentcore` port.
 */
export { resolveSingleTarget } from './local/target-picker.js';

/**
 * `start-service` + `start-alb` shared ECS service emulator engine — the
 * core orchestrator that boots ECS replicas on docker, attaches the per-stack
 * Cloud Map / Service Connect overlay, optionally fronts the replicas with
 * the local ALB front-door HTTP(S) server (`--alb-listener`), and tears
 * down on SIGINT. `runEcsServiceEmulator` is the entry point both CLI
 * commands wrap. `addCommonEcsServiceOptions` is the shared option-block
 * factory both commands compose. `parseMaxTasks` / `parseRestartPolicy`
 * are the option-parser helpers. `resolveSharedSidecarCredentials` and
 * `buildEcsImageResolutionContext` are pre-boot helpers exposed for hosts
 * that wrap the engine for their own test setup. `MAX_TASKS_SUBNET_RANGE_CAP`
 * documents the per-network replica cap. The `Planned*` / `ServiceBoot`
 * / `EmulatorStrategy` / `FrontDoorPlan` types describe the engine's
 * pre-boot plan + strategy hook surface for shim hosts (e.g. cdkd) that
 * port the CLI commands themselves but reuse the engine. Exposed only as
 * the consuming host's `import` statements require them.
 */
export {
  addCommonEcsServiceOptions,
  addImageOverrideOptions,
  // Issue #249 — shared ECS option-helpers exposed so host CLIs (cdkd
  // etc.) that compose flag sets from cdk-local inherit the
  // `--cluster` default-once dedupe (C12) and the
  // `--assume-task-role` / `--assume-role` non-breaking alias pair
  // (C6) without reproducing them inline. `EcsAssumeRoleOptionsConfig`
  // lets a host omit the legacy `--assume-task-role` alias (#1007).
  ecsClusterOption,
  addEcsAssumeRoleOptions,
  resolveEcsAssumeRoleOption,
  type EcsAssumeRoleOptionsConfig,
  runEcsServiceEmulator,
  parseMaxTasks,
  parseRestartPolicy,
  resolveSharedSidecarCredentials,
  buildEcsImageResolutionContext,
  MAX_TASKS_SUBNET_RANGE_CAP,
  type EcsServiceEmulatorOptions,
  type EmulatorStrategy,
  type ServiceBoot,
  type FrontDoorPlan,
  type PlannedAction,
  type PlannedForwardAction,
  type PlannedRedirectAction,
  type PlannedFixedResponseAction,
  type PlannedForwardTarget,
  type PlannedEcsForwardTarget,
  type PlannedLambdaForwardTarget,
  type PlannedFrontDoorListener,
} from './cli/commands/ecs-service-emulator.js';

/**
 * Issue #238 / #240 — `cdkl start-service` / `cdkl start-alb`
 * `--image-override` family engine. `parseImageOverrideFlags` is the
 * pure flag parser; `resolveImageOverrides` walks the picker + boot
 * prompt against the pinned target set; `runImageOverrideBuilds`
 * runs the `docker build` pass per covered Dockerfile and returns
 * the deterministic local tag per target. `buildImageOverrideTag` is
 * exposed so a host CLI can reproduce the same tag-naming convention
 * if it wraps the engine for a custom build orchestration.
 *
 * Issue #240 additions: `enforceImageOverrideOrphans` is the
 * orphan-validation pass that fires after Stage 3 (boot prompt) — a
 * per-service flag (`<svc>:KEY=VAL` etc.) naming a service the
 * resolved override map does NOT cover throws `LocalStartServiceError`.
 * `mergeForService` produces the effective build inputs for one
 * service target by layering its per-service overlay on top of the
 * globals (per-service wins on key collision); host CLIs reuse it
 * when they bypass `resolveImageOverrides` and assemble entries
 * directly. `PerServiceBuildInputs` is the per-service overlay type
 * referenced from `RawImageOverrideFlags.perService`.
 *
 * Re-exported via `cdk-local/internal` so host CLIs (e.g. cdkd)
 * inherit the same override pipeline without a byte-identical copy.
 */
export {
  parseImageOverrideFlags,
  resolveImageOverrides,
  runImageOverrideBuilds,
  buildImageOverrideTag,
  enforceImageOverrideOrphans,
  canonicalizeImageOverrideKeys,
  mergeForService,
  ImageOverrideError,
  type ImageOverrideEntry,
  type ImageOverrideMap,
  type ImageOverrideGlobals,
  type PerServiceBuildInputs,
  type RawImageOverrideFlags,
} from './local/image-override-engine.js';

/**
 * `start-alb` front-door target resolver — maps an ALB target string to a
 * `ResolvedFrontDoor` (listener-by-listener forwarded targets, listener-rule
 * conditions, redirect / fixed-response actions, plus `default_action`).
 * `resolveAlbFrontDoor` is the entry point; `isApplicationLoadBalancer`
 * is the type-narrowing predicate the resolver uses for ApplicationLoadBalancer
 * vs NetworkLoadBalancer disambiguation. Exposed only as the consuming
 * host's `import` statements require them.
 */
export {
  resolveAlbFrontDoor,
  isApplicationLoadBalancer,
  type ResolvedListenerAction,
  type FrontDoorForwardTarget,
} from './local/elb-front-door-resolver.js';

/**
 * `start-alb` ALB-specific option block + strategy entry points. The flags
 * `addAlbSpecificOptions` registers (`--lb-port`, `--tls`, `--tls-cert`,
 * `--tls-key`, `--no-verify-auth`, `--bearer-token`, `--watch`) are the
 * ones that only apply to an ALB-fronted local emulator and sit on top of
 * {@link addCommonEcsServiceOptions}. Sharing the block keeps host CLIs
 * (e.g. cdkd's `local start-alb`) auto-inheriting any new ALB-only flag the
 * upstream cdk-local CLI adds — no manual `.addOption(...)` duplication.
 * `albStrategy` / `resolveAlbTarget` / `parseLbPortOverrides` are the
 * matching strategy + target-resolution helpers a host wrapping
 * `runEcsServiceEmulator` calls directly.
 */
export {
  addAlbSpecificOptions,
  albStrategy,
  resolveAlbTarget,
  parseLbPortOverrides,
} from './cli/commands/local-start-alb.js';

/**
 * Per-command "specific" option blocks for the remaining `cdkl` commands —
 * extracted so host CLIs (e.g. cdkd) that wrap the same factories can
 * compose `add<Cmd>SpecificOptions(cmd)` and auto-inherit every new
 * per-command flag the upstream cdk-local CLI adds, without a manual
 * `.addOption(...)` duplication on the host side. Each helper sits ON TOP
 * of the shared `commonOptions` / `appOptions` / `contextOptions` /
 * `regionOption` block (which the matching `create<Cmd>Command`
 * factory still composes around the helper). Mirrors the shape of
 * {@link addAlbSpecificOptions}.
 *
 * `addListSpecificOptions` is intentionally minimal (only `-l, --long`) so
 * the surface-contract test pattern (helper + common == factory output)
 * is uniform across every command, even when the per-command block is a
 * single flag.
 */
/**
 * `run-task` / `start-service` / `start-alb` per-container `docker logs
 * -f` streamer — pipes a docker container's stdout / stderr to the host
 * `process.stdout` / `process.stderr` with a caller-supplied line prefix
 * and returns a stop function for the caller's `finally`. Exposed for
 * host CLIs (e.g. cdkd) whose still-local task / service runners attach
 * the same foreground log surface — they import this helper instead of
 * carrying a byte-identical copy.
 */
export { attachContainerLogStreamer } from './local/container-log-streamer.js';

export { addListSpecificOptions } from './cli/commands/local-list.js';
export { addRunTaskSpecificOptions } from './cli/commands/local-run-task.js';
export { addInvokeSpecificOptions } from './cli/commands/local-invoke.js';
export { addInvokeAgentCoreSpecificOptions } from './cli/commands/local-invoke-agentcore.js';
export { addStartAgentCoreSpecificOptions } from './cli/commands/local-start-agentcore.js';
export { addStartWebFunctionSpecificOptions } from './cli/commands/local-start-web-function.js';
/**
 * `start-web-function` (issue #831) building blocks, for a host CLI that serves
 * a Lambda Web Function itself: target -> one revision, the two seams (code
 * artifact, runtime table), the `ServiceConfig` env mapping and the container
 * runner with its HTTP readiness wait.
 */
export {
  resolveWebFunctionTarget,
  WebFunctionResolutionError,
  WEB_FUNCTION_TYPE,
  WEB_FUNCTION_REVISION_TYPE,
  WEB_FUNCTION_ENDPOINT_TYPE,
  type ResolvedWebFunction,
  type ResolvedWebFunctionEndpoint,
  type WebFunctionRevisionWeight,
  type WebFunctionRevisionSelection,
} from './local/web-function-resolver.js';
export {
  parseWebFunctionBuildConfig,
  resolveWebFunctionArtifact,
  disposeWebFunctionArtifact,
  type WebFunctionArtifact,
  type WebFunctionZipArtifact,
  type WebFunctionImageArtifact,
  type WebFunctionCodeConfig,
} from './local/web-function-artifact.js';
// Map a template's S3 object reference to its cdk.out file asset: the literal
// key lookup, and `Fn.select(i, deployment.objectKeys)` of a BucketDeployment.
// A host resolving a Web Function revision's code calls
// `parseWebFunctionBuildConfig(id, buildConfig, stack.template)`, which uses these.
export {
  findFileAssetForObjectKey,
  isBucketDeploymentResource,
  bucketDeploymentSourceObjectKeys,
  resolveBucketDeploymentObjectKey,
  type BucketDeploymentObjectKeyResolution,
} from './local/s3-object-asset.js';
export {
  resolveWebFunctionRuntime,
  supportedWebFunctionRuntimes,
  defaultWebFunctionPlatform,
  buildNodeEntryFileStart,
  WEB_FUNCTION_RUNTIMES,
  type WebFunctionRuntimeSpec,
  type WebFunctionStartCommand,
} from './local/web-function-runtime.js';
export {
  readWebFunctionServiceConfig,
  buildWebFunctionLambdaView,
  webFunctionAssumeRole,
  finalizeWebFunctionEnv,
  webFunctionFidelityWarnings,
  WEB_FUNCTION_HTTP_ENDPOINT_ENV,
  type WebFunctionServiceConfig,
} from './local/web-function-service-config.js';
export {
  planWebFunctionContainer,
  startWebFunctionContainer,
  waitForWebFunctionReady,
  watchContainerExit,
  containerFailure,
  readContainerLogTail,
  RecentOutput,
  WEB_FUNCTION_CONTAINER_PORT,
  type StartWebFunctionContainerOptions,
  type WebFunctionContainerPlan,
  type ProbeOutcome,
} from './local/web-function-runner.js';
export {
  addStartMicrovmSpecificOptions,
  readRunHookPayload,
  buildMicrovmLambdaView,
  finalizeMicrovmEnv,
  microvmFidelityWarnings,
} from './cli/commands/local-start-microvm.js';
/**
 * `start-microvm` (issue #835) building blocks, for a host CLI that runs
 * Lambda MicroVMs itself: target -> one MicrovmImage and its config, the code
 * artifact (cdk.out asset -> Dockerfile build context), the image build, the
 * lifecycle-hook driver, one MicroVM's container lifecycle, and the per-MicroVM
 * front door (port routing, header stripping, control endpoint).
 */
export {
  resolveMicrovmImageTarget,
  readMicrovmImageConfig,
  resolveMicrovmCodeArtifact,
  disposeMicrovmCodeArtifact,
  s3KeyOfUri,
  MicrovmResolutionError,
  MICROVM_IMAGE_TYPE,
  MICROVM_DEFAULT_INGRESS_PORT,
  type MicrovmImageConfig,
  type MicrovmHookConfig,
  type MicrovmHookName,
  type MicrovmBuildHook,
  type MicrovmRuntimeHook,
  type MicrovmCodeArtifact,
  type ResolvedMicrovmImage,
} from './local/microvm-image.js';
export {
  pollBuildHook,
  callRuntimeHook,
  waitForAppAnswer,
  postHook,
  runHookBody,
  generateMicrovmId,
  MicrovmHookError,
  MICROVM_HOOK_PATH_PREFIX,
  MAX_RUN_HOOK_PAYLOAD_BYTES,
  type HookEndpoint,
  type HookPostResult,
  type MicrovmHookDeps,
} from './local/microvm-hooks.js';
export {
  startMicrovmFrontDoor,
  selectTargetPort,
  stripMicrovmProxyHeaders,
  rewriteUpgradeResponseHead,
  MicrovmStateError,
  MICROVM_CONTROL_PATH,
  PROXY_PORT_HEADER,
  MICROVM_WS_BASE_PROTOCOL,
  type MicrovmState,
  type MicrovmProxyTarget,
  type MicrovmFrontDoorOptions,
  type RunningMicrovmFrontDoor,
  type PortSelection,
} from './local/microvm-front-door.js';
export {
  LocalMicrovm,
  buildMicrovmImage,
  microvmImageTag,
  readExposedPorts,
  planMicrovmPorts,
  setContainerPaused,
  DEFAULT_TERMINATE_HOOK_TIMEOUT_MS,
  type LocalMicrovmOptions,
  type LocalMicrovmDeps,
} from './local/microvm-runner.js';
export { addStartApiSpecificOptions } from './cli/commands/local-start-api.js';
export {
  addStartServiceSpecificOptions,
  serviceStrategy,
} from './cli/commands/local-start-service.js';

/**
 * `start-cloudfront` (issue #363) command surface: the per-command option
 * block (`--port` / `--host` / `--origin` / `--tls` / `--tls-cert` /
 * `--tls-key` / `--watch`), the distribution target resolver, and the
 * `--origin` override parser. A host CLI (e.g. cdkd's `local
 * start-cloudfront`) composes `addStartCloudFrontSpecificOptions(cmd)` on top
 * of the shared common / app / context block and calls `resolveCloudFrontTarget`
 * to map a target string to its distribution logical id.
 */
export {
  addStartCloudFrontSpecificOptions,
  resolveCloudFrontTarget,
  parseOriginOverrides,
  parseKvsFileOverrides,
  normalizeKvsFileKeys,
  LocalStartCloudFrontError,
} from './cli/commands/local-start-cloudfront.js';

/**
 * `start-cloudfront` runtime layer (issue #363): the distribution resolver
 * (synthesized `AWS::CloudFront::Distribution` -> behaviors / CloudFront
 * Functions / S3 origins / Lambda Function URL origins / Web Function endpoint
 * origins / custom error responses), the in-process CloudFront Function `node:vm` runtime, the S3
 * static-origin server, the Lambda Function URL origin server (issue #376),
 * and the local HTTP/HTTPS distribution server. Exposed for host CLIs that
 * drive the same local-CloudFront serving without re-importing the command
 * factory.
 */
export {
  resolveCloudFrontDistribution,
  isCloudFrontDistribution,
  pickFunctionUrlLogicalIdFromOrigin,
  pickWebFunctionEndpointLogicalIdFromOrigin,
  pickTargetFunctionLogicalId,
  pickLambdaEdgeFunctionLogicalId,
  describeS3OriginDomain,
  extractKvsAssociations,
  pickKvsLogicalIdFromArn,
  CLOUDFRONT_DISTRIBUTION_TYPE,
  type ResolvedDistribution,
  type ResolvedBehavior,
  type ResolvedOrigin,
  type ResolvedCloudFrontFunction,
  type ResolvedLambdaEdge,
  type ResolvedLambdaEdgeAssoc,
} from './local/cloudfront-resolver.js';
/**
 * Lambda@Edge support for `start-cloudfront` (issue #400): the event/response
 * wire format between the local HTTP pipeline and the Lambda@Edge contract
 * (`{ Records: [{ cf }] }`, four event types). A host CLI driving the same
 * local-CloudFront serving reuses these to translate requests to / from a
 * Lambda@Edge function it boots itself.
 */
export {
  buildEdgeRequestEvent,
  buildEdgeResponseEvent,
  applyEdgeRequestResult,
  applyEdgeResponseResult,
  httpHeadersToEdge,
  edgeHeadersToHttp,
  type EdgeEvent,
  type EdgeRequest,
  type EdgeResponse,
  type EdgeRequestInput,
  type EdgeResponseResult,
  type EdgeEventType,
} from './local/cloudfront-edge-event.js';
export {
  compileCloudFrontFunction,
  runViewerRequest,
  runViewerResponse,
  stripCloudFrontImport,
  type CompiledCloudFrontFunction,
  type CloudFrontKvsAssociation,
  type CfRequest,
  type CfResponse,
} from './local/cloudfront-function-runtime.js';
/**
 * CloudFront KeyValueStore support for `start-cloudfront`'s CloudFront
 * Functions (issue #399): the binding-agnostic `cf` module shim + local-file
 * data source, the deployed-store (`GetKey`) data source, and the command-layer
 * orchestration that resolves a function's KVS bindings (deployed via
 * `--from-cfn-stack`, or a local JSON map via `--kvs-file`) and attaches the
 * `cf` module to each compiled function. A host CLI wiring KVS-backed
 * CloudFront Functions reuses `resolveKvsModulesForDistribution` with its own
 * deployed-ARN resolver.
 */
export {
  createCloudFrontModule,
  createUnboundCloudFrontModule,
  createLocalFileKvsDataSource,
  type CloudFrontModule,
  type CloudFrontKvsHandle,
  type KvsDataSource,
} from './local/cloudfront-kvs.js';
export {
  createDeployedKvsDataSource,
  resolveDeployedKvsArnByName,
  type CreateDeployedKvsDataSourceOptions,
} from './local/cloudfront-kvs-client.js';
export {
  resolveKvsModulesForDistribution,
  idFromArn,
  type DeployedKvsRef,
  type ResolveKvsModulesOptions,
} from './local/cloudfront-kvs-binding.js';
export {
  serveFromStaticOrigin,
  resolveErrorResponseCandidates,
  type StaticOriginResult,
  type ResolvedCustomErrorResponse,
  type ErrorResponseCandidate,
} from './local/cloudfront-static-origin.js';
/**
 * Deployed-S3 read-through origin for `start-cloudfront` (issue #405): serves an
 * S3 origin that has no local BucketDeployment source by reading the deployed
 * bucket from real S3 on demand (the front/back-split case). A host CLI wrapping
 * `start-cloudfront` reuses `createS3OriginReader` to build the per-origin reader
 * the server dispatches `s3-deployed` origins to.
 */
export {
  createS3OriginReader,
  classifyS3Error,
  type S3OriginReader,
  type S3OriginReaderOptions,
  type S3OriginCredentials,
  type S3ObjectFetcher,
  type S3FetchResult,
} from './local/cloudfront-s3-origin.js';
/**
 * Deployed-distribution bucket resolution for `start-cloudfront` (issue #405
 * follow-up): `cloudfront:GetDistributionConfig` -> the origin's deployed
 * `DomainName` -> bucket name, for a deployed-S3 origin whose bucket name is a
 * pure intrinsic (not resolvable from the local template or stack state). A
 * host CLI wrapping `start-cloudfront` reuses `resolveDeployedOriginBucket`.
 */
export {
  resolveDeployedOriginBucket,
  type ResolveDeployedOriginBucketOptions,
  type CloudFrontClientCredentials,
} from './local/cloudfront-distribution-config.js';
export {
  serveLambdaUrlOrigin,
  type LambdaUrlOriginRequest,
  type LambdaUrlOriginResult,
} from './local/cloudfront-lambda-origin.js';
export {
  startCloudFrontServer,
  matchBehavior,
  type StartedCloudFrontServer,
  type LambdaUrlInvokerMap,
} from './local/cloudfront-server.js';

/**
 * Shared `--profile` plumbing helpers (issue #245). Every STS-touching
 * call site across `cdkl` commands now goes through these two helpers
 * so a host CLI (e.g. cdkd) wrapping the same factories inherits the
 * same `--profile` precedence — both for credentials AND region —
 * without having to re-implement it. `resolveProfileCredentials`
 * returns the credential triple + the profile's configured region;
 * `buildStsClientConfig` returns the `STSClient` constructor config
 * that omits empty `region` / `profile` fields, matching the inline
 * `{ ...(region && { region }) }` shape callers used to write by hand.
 */
export { resolveProfileCredentials, buildStsClientConfig } from './utils/profile-resolver.js';

/**
 * A host's ambient default region (go-to-k/cdk-local#963). A host that copies
 * a DEFAULT region into `process.env.AWS_REGION` (cdkd's `--aws-emulator`
 * copies the emulator run's configured region when the shell names none)
 * calls `setAmbientDefaultRegion(region)` beside the copy. cdk-local's region
 * chains then read `AWS_REGION` through `namedEnvAwsRegion()`, which skips
 * the copy, and fall back to `ambientDefaultRegion()` only after the stack's
 * `env.region` and the state record's region, so a region-pinned stack keeps
 * its own region. The default counts only while `AWS_REGION` still holds it;
 * `setAmbientDefaultRegion(undefined)` forgets it. Standalone `cdkl` never
 * calls the setter, so its chains are unchanged.
 */
export {
  setAmbientDefaultRegion,
  namedEnvAwsRegion,
  ambientDefaultRegion,
} from './utils/ambient-default-region.js';

/**
 * Proxy-aware AWS SDK client plumbing (issue #634). The AWS SDK v3 does not
 * read `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` on its own, so every SDK
 * client construction in cdk-local spreads `buildProxyClientConfig()`
 * (directly, or via `buildStsClientConfig`). Host-side use case: a host CLI
 * (e.g. cdkd) constructing its own SDK clients alongside cdk-local's spreads
 * the same fragment so both honor the same proxy environment with the same
 * `NO_PROXY` semantics — including the SSO / SSOOIDC credential-chain hops,
 * which do not inherit a service client's `requestHandler` on their own.
 * The fragment is empty when no proxy variable is set, or when every set one
 * names a scheme cdk-local cannot speak (a SOCKS-only `ALL_PROXY`, warned
 * once), so spreading it is always safe.
 */
export {
  buildProxyClientConfig,
  isProxyEnvConfigured,
  type AwsProxyClientConfig,
} from './utils/aws-proxy.js';

/**
 * Workload identity under `--role-arn` (go-to-k/cdk-local#783). A host whose
 * `--role-arn` is a DEPLOY identity sets the embed config's
 * `workloadIdentity: 'caller'`. When the host performs the assume itself
 * (its own `applyRoleArnIfSet`), it calls `recordAssumedRole` with the
 * pre-assume triple (`readEnvCallerCredentials()` read BEFORE it overwrites
 * `AWS_*`), so cdk-local's workload sites — a literal layer ARN fetch, a
 * `--from-cfn-stack` provider — resolve as the caller on the host's own
 * commands too. Write-once per process: a second record throws
 * `SECOND_ASSUME_MESSAGE`. `workloadClientConfig` / `workloadStsClientConfig`
 * are the fragments those sites spread.
 */
export {
  recordAssumedRole,
  assumedRoleRecorded,
  readEnvCallerCredentials,
  resetWorkloadIdentity,
  workloadClientConfig,
  workloadStsClientConfig,
  deployAccountStsClientConfig,
  SECOND_ASSUME_MESSAGE,
  type CallerCredentials,
} from './utils/workload-identity.js';

/**
 * Docker registry credential isolation (go-to-k/cdk-local#917, #918). Under
 * `--aws-emulator` the host's own ECR login must never reach a registry-touching
 * docker spawn. A host (e.g. cdkd) running its own `docker pull` / `build` /
 * `run` reuses these so it inherits the same behavior: `dockerRegistryEnv` is
 * the spawn `env` (a per-run `DOCKER_CONFIG` stripped of ECR credentials via
 * `stripEcrCredentials`), `noImplicitEcrPullArgs` adds `--pull never` for an
 * ECR image to `docker run`, and `isEcrRegistryConfigKey` is the loose
 * ECR-host test both build on.
 */
export {
  dockerRegistryEnv,
  noImplicitEcrPullArgs,
  stripEcrCredentials,
  isEcrRegistryConfigKey,
} from './utils/docker-registry-config.js';

export { addStudioSpecificOptions } from './cli/commands/local-studio.js';

/**
 * `cdkl studio` building blocks (issue #282). The studio web console is
 * an interactive front over the same target enumeration + runners the
 * headless commands use; a host CLI embedding studio re-exports these to
 * boot the server and subscribe to the observation bus. The
 * `createLocalStudioCommand` factory itself is on the stable `cdk-local`
 * entry (`src/index.ts`); these low-level building blocks stay on the
 * unstable `cdk-local/internal` subpath for hosts that embed the server
 * directly rather than the whole subcommand.
 */
export {
  StudioEventBus,
  type StudioInvocationEvent,
  type StudioLogEvent,
  type StudioServeEvent,
  type StudioTargetKind,
} from './local/studio-events.js';
export {
  startStudioServer,
  toStudioTargetGroups,
  filterStudioTargetGroups,
  annotatePinnedEcsTargets,
  annotateEcsTaskPinnedTargets,
  annotateAlbPinnedBackingServices,
  type StudioServerOptions,
  type RunningStudioServer,
  type StudioTarget,
  type StudioTargetGroup,
} from './local/studio-server.js';
export {
  isCustomResourceLambdaTarget,
  filterStudioCustomResources,
  type FilterStudioCustomResourcesOptions,
} from './local/studio-custom-resource-filter.js';
export { renderStudioHtml } from './local/studio-ui.js';

/**
 * `cdkl studio` run dispatcher (issue #282, slice B). A host CLI embedding
 * studio wires `createStudioDispatcher(...).run` as the `startStudioServer`
 * `onRun` handler so the browser's `POST /api/run` runs a target by spawning
 * the host's own `invoke` subcommand as a child process (studio is a control
 * plane over the CLI). `coerceRunRequest` validates the untyped request body
 * a host's `onRun` receives into a typed {@link StudioRunRequest}.
 */
export {
  createStudioDispatcher,
  type StudioDispatcher,
  type StudioDispatchConfig,
  type StudioRunRequest,
  type StudioRunResult,
} from './local/studio-dispatch.js';
export {
  coerceRunRequest,
  coerceStopRequest,
  coerceServeRequest,
  resolveServeBaseUrl,
  type StudioServeRequestPayload,
} from './cli/commands/local-studio.js';

/**
 * `cdkl studio` request relay (issue #322). A host CLI embedding studio wires
 * `relayServeRequest` as the `startStudioServer` `onServeRequest` handler so
 * the browser's in-workspace HTTP composer can exercise a running serve via a
 * same-origin `POST /api/request` (avoiding a cross-origin fetch to the served
 * port). For api / alb the base URL is the capture-proxy endpoint (captured on
 * the timeline); for ecs published via `--host-port` it is the replica host URL.
 */
export {
  relayServeRequest,
  type ServeRequestInput,
  type ServeRequestResult,
} from './local/studio-request-relay.js';

/**
 * `cdkl studio` re-invoke (issue #284). A host CLI embedding studio wires
 * `reinvoke` as the `startStudioServer` `onReinvoke` handler so a past
 * Lambda / AgentCore timeline row can be re-run with an edited payload —
 * resolving the source target from the store and re-dispatching through the
 * same single-shot dispatcher `POST /api/run` uses, threading `reinvokeOf`.
 */
export { reinvoke, type ReinvokeInput, type ReinvokeDeps } from './local/studio-reinvoke.js';

/**
 * `cdkl studio` serve manager (issue #282, slice C1). A host CLI
 * embedding studio wires `createStudioServeManager(...)` so the browser's
 * `POST /api/run` for a long-running target (the `api` kind) starts the
 * host's own `start-api` subcommand as a managed child process — studio
 * is a control plane over the CLI — and `POST /api/stop` /
 * `GET /api/running` drive its lifecycle. The manager emits `serve`
 * events onto the {@link StudioEventBus} so the UI reflects running state
 * over SSE. `coerceStopRequest` validates the untyped `/api/stop` body.
 */
export {
  createStudioServeManager,
  type StudioServeManager,
  type StudioServeManagerConfig,
  type StudioServeRequest,
  type StudioStopRequest,
  type StudioServeState,
} from './local/studio-serve-manager.js';

/**
 * `cdkl studio` capture proxy (issue #282, slice C2). A host CLI
 * embedding studio gets this for free via the serve manager (which
 * fronts each HTTP serve endpoint with one), but it is re-exported so a
 * host can stand up its own capture proxy in front of any upstream:
 * `startStudioProxy(...)` forwards each request verbatim while emitting
 * `invocation` start/end events (request/response, bounded bodies) onto
 * the {@link StudioEventBus} so the browser timeline observes every
 * request to the served port (decision D4a).
 */
export {
  startStudioProxy,
  type StudioProxyConfig,
  type RunningStudioProxy,
} from './local/studio-proxy.js';

/**
 * `cdkl studio` in-memory event store (issue #282, slice C3). A host CLI
 * embedding studio wires `createStudioStore(bus)` and passes it to
 * `startStudioServer({ store })` so the browser's history (`GET
 * /api/history`), full-text log search (`GET /api/logs?q=`), and
 * per-request log binding at CloudWatch granularity (`GET
 * /api/invocations/<id>/logs`) are served from a bounded, newest-wins
 * window of the {@link StudioEventBus} events.
 */
export {
  createStudioStore,
  type StudioStore,
  type StudioStoreOptions,
  type StudioHistory,
  type StudioLogSearchOptions,
} from './local/studio-store.js';

/**
 * CloudFormation dynamic-reference resolution (issue #784): the one resolver
 * every cdk-local container-env builder runs on its final template-derived
 * env, and that the cross-stack substitution boundary runs (via
 * `SubstitutionContext.resolveDynamicReferences`) against the producer's
 * region. A host that assembles a container env with its OWN code — rather
 * than through a cdk-local command factory — calls
 * `resolveDynamicReferencesInEnv` after its `resolveEnvVars` step (skipping
 * the keys `keysNotFromTemplate` returns, region picked with
 * `firstUsableRegion`) and wires one shared `DynamicReferenceResolver` into
 * the substitution context, so a `{{resolve:...}}` token never reaches the
 * container as text. To let an `--env-vars` override skip the cross-stack
 * lookup too, it drops the keys `keysOverriddenBy` returns from the template
 * env (`withoutKeys`) BEFORE substitution. Resolved keys
 * belong on the `docker run` value-from-process-env path, like a decrypted
 * SecureString.
 */
export {
  DynamicReferenceResolutionError,
  DynamicReferenceResolver,
  containsDynamicReference,
  deployedFillMayBeSecret,
  firstUsableRegion,
  keysNotFromTemplate,
  keysOverriddenBy,
  parseDynamicReference,
  resolveDynamicReferencesInEnv,
  withoutKeys,
  type DynamicReference,
  type DynamicReferenceResolverOptions,
  type ResolveEnvDynamicReferencesOptions,
} from './local/dynamic-reference-resolver.js';

/**
 * AWS endpoint / trust / credential wiring for workload containers
 * (go-to-k/cdkd#6129-#6132). A host CLI's container commands either call
 * `activateWorkloadAwsWiring` with their `--aws-emulator` / `--ca-bundle`
 * / `--profile` options (cdk-local's docker-run layer then applies it to every
 * workload container it starts, and cdk-local's own AWS clients follow the
 * endpoint), or, for containers the host starts with its own docker code,
 * resolve it with `resolveWorkloadAwsWiring`, apply it with
 * `applyWorkloadAwsWiringToEnv` (env) + the wiring's `mounts`, and call
 * `startLoopbackForwarder` right after `docker run` when `loopbackPorts` is
 * non-empty — or, so a workload that calls AWS at once cannot race the
 * forwarder, start an owning forwarder FIRST
 * (`buildNamespaceOwnerForwarderDockerArgs` + `awaitLoopbackForwarderStatus`)
 * and the workload with `--network container:<forwarder>`. The env var is
 * `awsEmulatorEnvName()` (`<envPrefix>_AWS_EMULATOR`; `CDK_LOCAL_AWS_EMULATOR`
 * standalone).
 */
export {
  AUTH_OFF_PLACEHOLDER_CREDENTIALS,
  CA_TRUST_ENV_KEYS,
  HOST_CA_TRUST_ENV_KEYS,
  HOST_DEFAULT_CREDENTIALS_MISS_TTL_MS,
  EMULATOR_SCRUBBED_ENV_KEYS,
  activateWorkloadAwsWiring,
  displayEndpointValue,
  applyWorkloadAwsWiringToEnv,
  awsEmulatorSqsHostBlocks,
  logMixedModeForWorkload,
  collectHostEndpointOverrides,
  effectiveLoopbackPorts,
  DEFAULT_AWS_EMULATOR_URL,
  awsEmulatorEnvName,
  probeAwsEmulatorHealth,
  probeAwsEmulatorQueueUrls,
  resolveAwsEmulatorOption,
  getActiveWorkloadAwsWiring,
  getContainerCaBundlePath,
  getContainerJavaTruststorePath,
  javaTruststoreToolOptions,
  mergeJavaToolOptions,
  parseAwsEndpoint,
  readEmulatorRunFiles,
  readProfileEndpointSettings,
  resolveHostDefaultCredentials,
  takeAwsEmulatorStateSourceHint,
  resolveWorkloadAwsWiring,
  setActiveWorkloadAwsWiring,
  writeCaBundleFile,
  loopbackForwarderPlan,
  type MixedModeWiring,
  type AwsEmulatorSidecarWiring,
  type EmulatorRunFiles,
  type ParsedAwsEndpoint,
  type ResolveWorkloadAwsWiringOptions,
  type WorkloadAwsWiring,
  type WorkloadAwsWiringCommandOptions,
  type WorkloadMount,
} from './local/workload-aws-wiring.js';
export { removeKeptWorkloadTempDir } from './local/workload-temp-dirs.js';
export {
  LOOPBACK_FORWARDER_IMAGE,
  buildLoopbackForwarderDockerArgs,
  buildNamespaceOwnerForwarderDockerArgs,
  awaitLoopbackForwarderStatus,
  ensureForwarderImage,
  describeForwarderFailure,
  startLoopbackForwarder,
  type LoopbackForwarderResult,
  type StartLoopbackForwarderOptions,
  type LoopbackForwarderNamespace,
  type NamespaceOwnerForwarderOptions,
} from './local/loopback-forwarder.js';
export {
  getAwsEndpointOverride,
  setAwsEndpointOverride,
  awsEndpointOverrideClientConfig,
  type AwsEndpointOverride,
} from './utils/aws-proxy.js';
/**
 * Per-service routing of a host's OWN AWS clients in AWS Emulator mixed mode
 * (go-to-k/cdk-local#898, inverted in go-to-k/cdk-local#908).
 * `activateWorkloadAwsWiring` installs it; spread
 * `awsClientConfigForService('<ID>', { profile, workload })` FIRST in a client's config
 * (`<ID>` is the `AWS_ENDPOINT_URL_<ID>` suffix, e.g. `SECRETS_MANAGER`, or
 * the SDK's `serviceId`) and the client reads AWS Emulator UNLESS a
 * `"real-aws"` exception names that service — under `--aws-emulator` with no
 * exception always, without the flag never. When the fragment carries
 * `endpoint`, add no credentials of your own. For a read made FOR the
 * workload (a secret or parameter it receives), use
 * `workloadClientConfig({ profile, service, workload })`, which also honors
 * `workloadIdentity: 'caller'`. Deploy-artifact reads (an image token, a code
 * bundle) use `deployArtifactClientConfig({ service, profile, workload })`,
 * which routes the same way: the emulator under `--aws-emulator` unless a
 * `"real-aws"` exception names that service (`ECR`, `S3`), so an image that
 * only exists in real ECR is pulled from there.
 *
 * `workload` ({@link AwsEmulatorWorkload}: a function's `logicalId` +
 * `cdkPath`, or an ECS `containerName`) routes by THAT workload's own
 * exceptions (`Parameters` plus its own `--env-vars` sections), exactly as its
 * runtime calls go (go-to-k/cdk-local#902). Omit it only for a call that
 * serves no single workload; that call follows the `Parameters` exceptions.
 * `awsEmulatorRealServices(workload)` lists the excepted ids (for per-service
 * name resolution). A host that resolves the wiring itself installs it with
 * `setAwsEmulatorServiceRouting({ realServices: wiring.mixed.realServices,
 * override: wiring.mixed.emulatorClientOverride, envOverrides: <parsed
 * --env-vars> })`; without `envOverrides` every call routes by `realServices`.
 */
export {
  awsClientConfigForService,
  awsEmulatorRealServices,
  deployArtifactClientConfig,
  isAwsServiceRoutedToEmulator,
  normalizeAwsEndpointServiceId,
  setAwsEmulatorServiceRouting,
  getAwsEmulatorServiceRouting,
  type AwsEmulatorServiceRouting,
  type AwsEmulatorWorkload,
} from './utils/aws-proxy.js';
/**
 * AWS Emulator mixed mode (go-to-k/cdkd#6150, go-to-k/cdk-local#908):
 * `--aws-emulator` sends every service to the emulator; a `"real-aws"` value on
 * `AWS_ENDPOINT_URL_<SERVICE>` in `--env-vars` carves that service out to real
 * AWS. With at least one exception the workload holds the real identity, its
 * global endpoint is a re-signing sidecar (the emulator's keys), and each
 * excepted service gets its real endpoint (`realAwsEndpointFor`).
 * `activateWorkloadAwsWiring({ envVars })` does it all for a host that uses
 * cdk-local's docker-run layer. A host that reads `--env-vars` itself scans
 * with `readAwsEmulatorEnvVarsFile` (reads a pipe-backed path once; read the
 * file's text through `readEnvVarsFileText` so the host's own read sees the
 * same text) or `findRealAwsExceptions` / `findLegacyAwsEmulatorSentinels`,
 * refuses bad ones with `validateAwsEmulatorEnvVars` (the old `"aws-emulator"`
 * sentinel in any mode; under `--aws-emulator` a bare `AWS_ENDPOINT_URL` and
 * a suffix outside `AWS_ENDPOINT_SERVICE_IDS`), and passes the exceptions to
 * `resolveWorkloadAwsWiring` (`realAwsExceptions`); the wiring's `mixed` then
 * carries the sidecar endpoint and config, and `loopbackForwarderPlan` splits
 * a container's ports. Per-service name resolution:
 * `createMixedModeStateProvider` over an emulator and a real provider
 * (`CfnLocalStateProviderOptions.endpointOverride`, or a host's own provider
 * built with `awsEndpointOverrideClientConfig(
 * wiring.mixed.emulatorClientOverride)`), with `resourceTypeMatchesService`
 * for the type-to-service test.
 */
export {
  LEGACY_AWS_EMULATOR_SENTINEL,
  MIXED_MODE_RESIGN_PORT,
  REAL_AWS_SENTINEL,
  createMixedModeStateProvider,
  describeRealAwsExceptions,
  findLegacyAwsEmulatorSentinels,
  findRealAwsExceptions,
  isLegacyAwsEmulatorSentinel,
  isRealAwsSentinel,
  legacyAwsEmulatorSentinelMessage,
  readAwsEmulatorEnvVarsFile,
  realAwsEndpointFor,
  realAwsServicesForWorkload,
  realAwsServicesOf,
  resourceTypeMatchesService,
  validateAwsEmulatorEnvVars,
  type AwsEmulatorEnvVarsScan,
  type MixedModeStateProviderOptions,
  type RealAwsException,
} from './local/aws-emulator-mixed-mode.js';
/**
 * SQS queue URLs under `--aws-emulator` (go-to-k/cdk-local#947): the env
 * rewrite `applyWorkloadAwsWiringToEnv` applies, and the host names
 * `awsEmulatorSqsHostBlocks` blocks, for a host's own container assembly.
 */
export {
  REAL_SQS_QUEUE_URL,
  isRealAwsHost,
  realSqsHostnames,
  repointLocalSqsQueueUrlsInEnv,
  rewriteSqsQueueUrlsInEnv,
  sqsEmulatorOriginOf,
} from './local/aws-emulator-sqs-routing.js';
/**
 * Per-workload names in a command serving several workloads
 * (go-to-k/cdk-local#905): resolve the shared names for `UNNAMED_WORKLOAD`
 * (`Parameters` exceptions only), and each group `groupWorkloadsRoutedApart`
 * returns with its own provider (`behavior.workload` = the group's workload).
 * Host-side use case: a host's own multi-workload commands (cdkd's
 * `start-api` / `run-task`).
 */
export {
  UNNAMED_WORKLOAD,
  groupWorkloadsRoutedApart,
  type WorkloadRouteGroup,
} from './cli/commands/local-state-source.js';
export { AWS_ENDPOINT_SERVICE_IDS } from './local/aws-endpoint-service-ids.js';
export {
  buildJavaTrustStore,
  createMixedModeTlsMaterials,
  type MixedModeTlsMaterials,
} from './local/mixed-mode-tls.js';
export {
  MIXED_MODE_RESIGN_BODY_CAP_BYTES,
  type ResignSidecarConfig,
} from './local/emulator-resign-sidecar.js';
export { awsEndpointOptions, addAwsEndpointOptions } from './cli/options.js';
export { attachLoopbackForwarder, withWorkloadAwsWiring } from './local/docker-runner.js';

/**
 * CDK `NestedStack` support (go-to-k/cdk-local#986), for a host that
 * synthesizes on its own (cdkd): call `expandNestedStacks` on the
 * synthesized stacks before resolving a target, so a function, API or task
 * in a nested stack resolves and its state source reads the nested stack.
 */
export {
  expandNestedStacks,
  rootStackName,
  topLevelStacks,
  withNestedDescendants,
  withNestedStacks,
  type NestedStackOrigin,
} from './synthesis/nested-stacks.js';
