/**
 * Unstable internal surface for shim hosts (e.g. cdkd), no semver guarantee; the public API is
 * src/index.ts.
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
  webSocketApiMatchesIdentifier,
  filterWebSocketApisByIdentifiers,
  availableWebSocketApiIdentifiers,
  type DiscoveredWebSocketApi,
  type WebSocketRouteEntry,
} from './local/websocket-route-discovery.js';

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

export {
  envVarsExpandedKeys,
  readEnvVarsFileText,
  resolveEnvVars,
  type EnvOverrideFile,
} from './local/env-resolver.js';

export { attachStageContext, buildStageMap, type ResolvedStage } from './local/stage-resolver.js';

export { CloudMapRegistry, type RegistrationHandle } from './local/cloud-map-registry.js';

export {
  resolveRuntimeCodeMountPath,
  resolveRuntimeFileExtension,
  resolveRuntimeImage,
} from './local/runtime-image.js';

export {
  buildConnectEvent,
  buildDisconnectEvent,
  buildMessageEvent,
  type WebSocketHandshakeSnapshot,
  type WebSocketLambdaEvent,
} from './local/websocket-event.js';

export {
  ConnectionRegistry,
  type ConnectionRegistryEntry,
  buildMgmtEndpointEnvUrl,
  handleConnectionsRequest,
  parseConnectionsPath,
} from './local/websocket-mgmt-api.js';

export { bufferToBody } from './local/websocket-body.js';

export {
  HOST_GATEWAY_MIN_VERSION,
  probeHostGatewaySupport,
  resolveHostGatewayExtraHosts,
  HOST_DOCKER_INTERNAL_GATEWAY,
} from './local/docker-version.js';

export {
  availableApiIdentifiers,
  filterRoutesByApiIdentifier,
  filterRoutesByApiIdentifiers,
  groupRoutesByServer,
  type ApiServerGroup,
} from './local/api-server-grouping.js';

export { resolveApiTargetSubset, type ApiTargetSubset } from './cli/commands/local-start-api.js';

export { materializeLayerFromArn } from './local/layer-arn-materializer.js';

export {
  applyCorsResponseHeaders,
  buildCorsConfigByApiId,
  buildCorsConfigFromCloudFrontChain,
  isFunctionUrlOacFronted,
  matchPreflight,
  type CorsConfig,
} from './local/cors-handler.js';

export {
  derivePseudoParametersFromRegion,
  formatSameStackRepoGap,
  formatStateRemedy,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
  type ImageResolutionContext,
} from './local/intrinsic-image.js';

export {
  startApiServer,
  readMtlsMaterialsFromDisk,
  type ServerState,
  type StartedApiServer,
  type MtlsServerConfig,
} from './local/http-server.js';

export {
  attachAuthorizers,
  resolveJwtAuthorizerIntrinsics,
  warnUnenforcedRouteAuthSettings,
  type AuthorizerInfo,
  type RouteWithAuth,
} from './local/authorizer-resolver.js';

export { defaultCredentialsLoader, type CredentialsLoader } from './local/sigv4-verify.js';

export {
  describeAwsFailureForWarn,
  describeCredentialLoadFailure,
} from './local/credential-error.js';

export { buildCloudMapIndex, type CloudMapIndex } from './local/cloud-map-resolver.js';

export { EcsTaskResolutionError } from './local/ecs-task-resolver.js';

export { assertEcsTaskImagesResolvable } from './local/ecs-task-resolver.js';

export { assertEcsTaskCommandsResolved } from './local/ecs-task-resolver.js';

export { containsCrossStackIntrinsic } from './local/state-resolver.js';

export { applyDeployedEnvFallback } from './local/state-resolver.js';

export { prefetchStateAttributes } from './local/state-attribute-readback.js';
export {
  ecsTargetTaskDefinitions,
  prefetchEcsStateAttributes,
  type EcsPrefetchScope,
} from './local/ecs-task-resolver.js';
export { sharedEcsPrefetchScope } from './cli/commands/ecs-service-emulator.js';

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

export {
  evaluateResponseParameters,
  pickResponseTemplate,
  selectIntegrationResponse,
  tryParseStatus,
  type IntegrationResponseEntry,
} from './local/integration-response-selector.js';

export { VtlEvaluationError } from './local/vtl-engine.js';

export {
  buildContainerImage,
  architectureToPlatform,
  type BuildContainerImageOptions,
} from './local/docker-image-builder.js';

export { LocalInvokeBuildError } from './utils/error-handler.js';

export {
  createFileWatcher,
  type FileWatcher,
  type FileWatcherOptions,
} from './local/file-watcher.js';

export {
  classifySourceChange,
  type ReloadAssetContext,
  type ReloadVerdict,
} from './local/source-change-classifier.js';

export { SOFT_RELOAD_COMPLETION_LOG_SUFFIX } from './local/ecs-service-runner.js';

export {
  DEFAULT_SHADOW_READY_TIMEOUT_MS,
  setShadowReadyTimeoutMs,
} from './local/ecs-service-runner.js';
export { createWatchPredicates, type WatchPredicates } from './cli/commands/local-start-api.js';

export {
  isLocalCdkAssetImage,
  describePinnedImageUri,
  listPinnedTargets,
  imageOverrideKeyAliases,
  type PinnedTargetEntry,
} from './local/image-pin-detector.js';
export { resolveWatchConfig, type CdkWatchConfig } from './cli/config-loader.js';

export { resolveSingleTarget } from './local/target-picker.js';

export {
  addCommonEcsServiceOptions,
  addImageOverrideOptions,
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

export {
  resolveAlbFrontDoor,
  isApplicationLoadBalancer,
  type ResolvedListenerAction,
  type FrontDoorForwardTarget,
} from './local/elb-front-door-resolver.js';

export {
  addAlbSpecificOptions,
  albStrategy,
  resolveAlbTarget,
  parseLbPortOverrides,
} from './cli/commands/local-start-alb.js';

export { attachContainerLogStreamer } from './local/container-log-streamer.js';

export { addListSpecificOptions } from './cli/commands/local-list.js';
export { addRunTaskSpecificOptions } from './cli/commands/local-run-task.js';
export { addInvokeSpecificOptions } from './cli/commands/local-invoke.js';
export { addInvokeAgentCoreSpecificOptions } from './cli/commands/local-invoke-agentcore.js';
export { addStartAgentCoreSpecificOptions } from './cli/commands/local-start-agentcore.js';
export { addStartWebFunctionSpecificOptions } from './cli/commands/local-start-web-function.js';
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

export {
  addStartCloudFrontSpecificOptions,
  resolveCloudFrontTarget,
  parseOriginOverrides,
  parseKvsFileOverrides,
  normalizeKvsFileKeys,
  LocalStartCloudFrontError,
} from './cli/commands/local-start-cloudfront.js';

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
export {
  createS3OriginReader,
  classifyS3Error,
  type S3OriginReader,
  type S3OriginReaderOptions,
  type S3OriginCredentials,
  type S3ObjectFetcher,
  type S3FetchResult,
} from './local/cloudfront-s3-origin.js';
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

export { resolveProfileCredentials, buildStsClientConfig } from './utils/profile-resolver.js';

export {
  setAmbientDefaultRegion,
  namedEnvAwsRegion,
  ambientDefaultRegion,
} from './utils/ambient-default-region.js';

export {
  buildProxyClientConfig,
  isProxyEnvConfigured,
  type AwsProxyClientConfig,
} from './utils/aws-proxy.js';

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

export {
  dockerRegistryEnv,
  noImplicitEcrPullArgs,
  stripEcrCredentials,
  isEcrRegistryConfigKey,
} from './utils/docker-registry-config.js';

export { addStudioSpecificOptions } from './cli/commands/local-studio.js';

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

export {
  relayServeRequest,
  type ServeRequestInput,
  type ServeRequestResult,
} from './local/studio-request-relay.js';

export { reinvoke, type ReinvokeInput, type ReinvokeDeps } from './local/studio-reinvoke.js';

export {
  createStudioServeManager,
  type StudioServeManager,
  type StudioServeManagerConfig,
  type StudioServeRequest,
  type StudioStopRequest,
  type StudioServeState,
} from './local/studio-serve-manager.js';

export {
  startStudioProxy,
  type StudioProxyConfig,
  type RunningStudioProxy,
} from './local/studio-proxy.js';

export {
  createStudioStore,
  type StudioStore,
  type StudioStoreOptions,
  type StudioHistory,
  type StudioLogSearchOptions,
} from './local/studio-store.js';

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
export {
  REAL_SQS_QUEUE_URL,
  isRealAwsHost,
  realSqsHostnames,
  repointLocalSqsQueueUrlsInEnv,
  rewriteSqsQueueUrlsInEnv,
  sqsEmulatorOriginOf,
} from './local/aws-emulator-sqs-routing.js';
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

export {
  expandNestedStacks,
  rootStackName,
  topLevelStacks,
  withNestedDescendants,
  withNestedStacks,
  type NestedStackOrigin,
} from './synthesis/nested-stacks.js';
