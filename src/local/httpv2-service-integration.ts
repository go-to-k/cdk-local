import type * as EventBridgeNs from '@aws-sdk/client-eventbridge';
import type * as KinesisNs from '@aws-sdk/client-kinesis';
import type * as SfnNs from '@aws-sdk/client-sfn';
import type * as SqsNs from '@aws-sdk/client-sqs';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { stringifyValue } from '../utils/stringify.js';
import { displayIdent } from '../utils/ident-display.js';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from './embed-config.js';
import {
  clampErrorName,
  describeAwsFailureForWarn,
  isAwsServiceException,
  sanitizeServiceExceptionMessage,
  stringifyThrown,
} from './credential-error.js';

const logger = getLogger();

export interface ServiceIntegrationSpec {
  subtype: SupportedSubtype;
  requestParameters: Readonly<Record<string, unknown>>;
  responseParameters?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface ServiceIntegrationResult {
  statusCode: number;
  body: string;
  headers: Record<string, string>;
}

export type SupportedSubtype =
  | 'EventBridge-PutEvents'
  | 'SQS-SendMessage'
  | 'SQS-ReceiveMessage'
  | 'SQS-DeleteMessage'
  | 'SQS-PurgeQueue'
  | 'Kinesis-PutRecord'
  | 'StepFunctions-StartExecution'
  | 'StepFunctions-StartSyncExecution'
  | 'StepFunctions-StopExecution'
  | 'AppConfig-GetConfiguration';

export const SUPPORTED_SUBTYPES: readonly SupportedSubtype[] = [
  'EventBridge-PutEvents',
  'SQS-SendMessage',
  'SQS-ReceiveMessage',
  'SQS-DeleteMessage',
  'SQS-PurgeQueue',
  'Kinesis-PutRecord',
  'StepFunctions-StartExecution',
  'StepFunctions-StartSyncExecution',
  'StepFunctions-StopExecution',
  'AppConfig-GetConfiguration',
];

export function isSupportedSubtype(value: unknown): value is SupportedSubtype {
  return typeof value === 'string' && (SUPPORTED_SUBTYPES as readonly string[]).includes(value);
}

const clientCache = new Map<string, unknown>();

async function getClient(service: string, region: string): Promise<unknown> {
  const key = `${service}:${region}`;
  const cached = clientCache.get(key);
  if (cached) return cached;
  let client: unknown;
  switch (service) {
    case 'sqs': {
      const mod = await import('@aws-sdk/client-sqs');
      client = new mod.SQSClient({ ...workloadClientConfig({ service: 'SQS' }), region });
      break;
    }
    case 'sns': {
      const mod = await import('@aws-sdk/client-sns');
      client = new mod.SNSClient({ ...workloadClientConfig({ service: 'SNS' }), region });
      break;
    }
    case 'eventbridge': {
      const mod = await import('@aws-sdk/client-eventbridge');
      client = new mod.EventBridgeClient({
        ...workloadClientConfig({ service: 'EVENTBRIDGE' }),
        region,
      });
      break;
    }
    case 'kinesis': {
      const mod = await import('@aws-sdk/client-kinesis');
      client = new mod.KinesisClient({ ...workloadClientConfig({ service: 'KINESIS' }), region });
      break;
    }
    case 'sfn': {
      const mod = await import('@aws-sdk/client-sfn');
      client = new mod.SFNClient({ ...workloadClientConfig({ service: 'SFN' }), region });
      break;
    }
    case 'ssm': {
      const mod = await import('@aws-sdk/client-ssm');
      client = new mod.SSMClient({ ...workloadClientConfig({ service: 'SSM' }), region });
      break;
    }
    default:
      throw new Error(`unknown service '${service}'`);
  }
  clientCache.set(key, client);
  return client;
}

export function _resetClientCacheForTest(): void {
  clientCache.clear();
}

export async function dispatchServiceIntegration(
  subtype: SupportedSubtype,
  resolvedParameters: Readonly<Record<string, string>>,
  defaultRegion: string
): Promise<ServiceIntegrationResult> {
  const region = (resolvedParameters['Region'] || defaultRegion).trim();
  if (!region) {
    return errorResponse(
      400,
      "No AWS region configured. Set --region, AWS_REGION, or pass a 'Region' RequestParameter."
    );
  }

  try {
    switch (subtype) {
      case 'EventBridge-PutEvents':
        return await dispatchEventBridgePutEvents(resolvedParameters, region);
      case 'SQS-SendMessage':
        return await dispatchSqsSendMessage(resolvedParameters, region);
      case 'SQS-ReceiveMessage':
        return await dispatchSqsReceiveMessage(resolvedParameters, region);
      case 'SQS-DeleteMessage':
        return await dispatchSqsDeleteMessage(resolvedParameters, region);
      case 'SQS-PurgeQueue':
        return await dispatchSqsPurgeQueue(resolvedParameters, region);
      case 'Kinesis-PutRecord':
        return await dispatchKinesisPutRecord(resolvedParameters, region);
      case 'StepFunctions-StartExecution':
        return await dispatchSfnStartExecution(resolvedParameters, region);
      case 'StepFunctions-StartSyncExecution':
        return await dispatchSfnStartSyncExecution(resolvedParameters, region);
      case 'StepFunctions-StopExecution':
        return await dispatchSfnStopExecution(resolvedParameters, region);
      case 'AppConfig-GetConfiguration':
        return await dispatchAppConfigGetConfiguration(resolvedParameters, region);
    }
  } catch (err) {
    return translateSdkError(subtype, err);
  }
}

async function dispatchEventBridgePutEvents(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['Detail', 'DetailType', 'Source']);
  const mod = await import('@aws-sdk/client-eventbridge');
  const client = (await getClient('eventbridge', region)) as EventBridgeNs.EventBridgeClient;
  const entry: Record<string, unknown> = {
    Detail: params['Detail'],
    DetailType: params['DetailType'],
    Source: params['Source'],
  };
  if (params['Time']) entry['Time'] = new Date(params['Time']);
  if (params['EventBusName']) entry['EventBusName'] = params['EventBusName'];
  if (params['Resources']) entry['Resources'] = splitCsv(params['Resources']);
  if (params['TraceHeader']) entry['TraceHeader'] = params['TraceHeader'];
  const response = await client.send(
    new mod.PutEventsCommand({ Entries: [entry as EventBridgeNs.PutEventsRequestEntry] })
  );
  return okJson(response);
}

async function dispatchSqsSendMessage(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['QueueUrl', 'MessageBody']);
  const mod = await import('@aws-sdk/client-sqs');
  const client = (await getClient('sqs', region)) as SqsNs.SQSClient;
  const input: Record<string, unknown> = {
    QueueUrl: params['QueueUrl'],
    MessageBody: params['MessageBody'],
  };
  if (params['DelaySeconds']) input['DelaySeconds'] = Number(params['DelaySeconds']);
  if (params['MessageDeduplicationId'])
    input['MessageDeduplicationId'] = params['MessageDeduplicationId'];
  if (params['MessageGroupId']) input['MessageGroupId'] = params['MessageGroupId'];
  if (params['MessageAttributes']) {
    input['MessageAttributes'] = parseJsonOrEmpty(params['MessageAttributes']);
  }
  if (params['MessageSystemAttributes']) {
    input['MessageSystemAttributes'] = parseJsonOrEmpty(params['MessageSystemAttributes']);
  }
  const response = await client.send(
    new mod.SendMessageCommand(input as unknown as SqsNs.SendMessageCommandInput)
  );
  return okJson(response);
}

async function dispatchSqsReceiveMessage(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['QueueUrl']);
  const mod = await import('@aws-sdk/client-sqs');
  const client = (await getClient('sqs', region)) as SqsNs.SQSClient;
  const input: Record<string, unknown> = { QueueUrl: params['QueueUrl'] };
  if (params['AttributeNames']) input['AttributeNames'] = splitCsv(params['AttributeNames']);
  if (params['MaxNumberOfMessages'])
    input['MaxNumberOfMessages'] = Number(params['MaxNumberOfMessages']);
  if (params['MessageAttributeNames'])
    input['MessageAttributeNames'] = splitCsv(params['MessageAttributeNames']);
  if (params['ReceiveRequestAttemptId'])
    input['ReceiveRequestAttemptId'] = params['ReceiveRequestAttemptId'];
  if (params['VisibilityTimeout']) input['VisibilityTimeout'] = Number(params['VisibilityTimeout']);
  if (params['WaitTimeSeconds']) input['WaitTimeSeconds'] = Number(params['WaitTimeSeconds']);
  const response = await client.send(
    new mod.ReceiveMessageCommand(input as unknown as SqsNs.ReceiveMessageCommandInput)
  );
  return okJson(response);
}

async function dispatchSqsDeleteMessage(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['QueueUrl', 'ReceiptHandle']);
  const mod = await import('@aws-sdk/client-sqs');
  const client = (await getClient('sqs', region)) as SqsNs.SQSClient;
  const response = await client.send(
    new mod.DeleteMessageCommand({
      QueueUrl: params['QueueUrl'],
      ReceiptHandle: params['ReceiptHandle'],
    })
  );
  return okJson(response);
}

async function dispatchSqsPurgeQueue(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['QueueUrl']);
  const mod = await import('@aws-sdk/client-sqs');
  const client = (await getClient('sqs', region)) as SqsNs.SQSClient;
  const response = await client.send(new mod.PurgeQueueCommand({ QueueUrl: params['QueueUrl'] }));
  return okJson(response);
}

async function dispatchKinesisPutRecord(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['StreamName', 'Data', 'PartitionKey']);
  const mod = await import('@aws-sdk/client-kinesis');
  const client = (await getClient('kinesis', region)) as KinesisNs.KinesisClient;
  const dataBytes = decodeBase64OrUtf8(params['Data'] ?? '');
  const input: Record<string, unknown> = {
    StreamName: params['StreamName'],
    Data: dataBytes,
    PartitionKey: params['PartitionKey'],
  };
  if (params['SequenceNumberForOrdering'])
    input['SequenceNumberForOrdering'] = params['SequenceNumberForOrdering'];
  if (params['ExplicitHashKey']) input['ExplicitHashKey'] = params['ExplicitHashKey'];
  const response = await client.send(
    new mod.PutRecordCommand(input as unknown as KinesisNs.PutRecordInput)
  );
  return okJson(response);
}

async function dispatchSfnStartExecution(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['StateMachineArn']);
  const mod = await import('@aws-sdk/client-sfn');
  const client = (await getClient('sfn', region)) as SfnNs.SFNClient;
  const input: Record<string, unknown> = { stateMachineArn: params['StateMachineArn'] };
  if (params['Name']) input['name'] = params['Name'];
  if (params['Input']) input['input'] = params['Input'];
  const response = await client.send(
    new mod.StartExecutionCommand(input as unknown as SfnNs.StartExecutionInput)
  );
  return okJson(response);
}

async function dispatchSfnStartSyncExecution(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['StateMachineArn']);
  const mod = await import('@aws-sdk/client-sfn');
  const client = (await getClient('sfn', region)) as SfnNs.SFNClient;
  const input: Record<string, unknown> = { stateMachineArn: params['StateMachineArn'] };
  if (params['Name']) input['name'] = params['Name'];
  if (params['Input']) input['input'] = params['Input'];
  if (params['TraceHeader']) input['traceHeader'] = params['TraceHeader'];
  const response = await client.send(
    new mod.StartSyncExecutionCommand(input as unknown as SfnNs.StartSyncExecutionInput)
  );
  return okJson(response);
}

async function dispatchSfnStopExecution(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  requireParams(params, ['ExecutionArn']);
  const mod = await import('@aws-sdk/client-sfn');
  const client = (await getClient('sfn', region)) as SfnNs.SFNClient;
  const input: Record<string, unknown> = { executionArn: params['ExecutionArn'] };
  if (params['Cause']) input['cause'] = params['Cause'];
  if (params['Error']) input['error'] = params['Error'];
  const response = await client.send(
    new mod.StopExecutionCommand(input as unknown as SfnNs.StopExecutionInput)
  );
  return okJson(response);
}

async function dispatchAppConfigGetConfiguration(
  params: Record<string, string>,
  region: string
): Promise<ServiceIntegrationResult> {
  // GetConfiguration is the legacy API in `@aws-sdk/client-appconfig` (not appconfigdata), which
  // is not a dependency.
  void params;
  void region;
  return errorResponse(
    501,
    `AppConfig-GetConfiguration is recognized but ${getEmbedConfig().productName} does not yet bundle @aws-sdk/client-appconfig. Use the deployed API for this subtype, or open an issue if you need local emulation.`
  );
}

/**
 * cdk-local's own request rejections need this class: their message is relayed verbatim, while
 * other non-service errors are withheld.
 */
class ServiceIntegrationRequestError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ServiceIntegrationRequestError';
    Object.setPrototypeOf(this, ServiceIntegrationRequestError.prototype);
  }
}

function requireParams(params: Record<string, string>, required: readonly string[]): void {
  const missing = required.filter((k) => !params[k] || params[k].trim() === '');
  if (missing.length > 0) {
    throw new ServiceIntegrationRequestError(
      `missing required RequestParameter(s): ${missing.join(', ')}`
    );
  }
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseJsonOrEmpty(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function decodeBase64OrUtf8(value: string): Uint8Array {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9+/]+=*$/.test(trimmed) && trimmed.length % 4 === 0 && trimmed.length > 0) {
    try {
      return Buffer.from(trimmed, 'base64');
    } catch {
      /** fall through */
    }
  }
  return Buffer.from(value, 'utf8');
}

function okJson(response: unknown): ServiceIntegrationResult {
  const stripped = stripSdkMetadata(response);
  return {
    statusCode: 200,
    body: JSON.stringify(stripped),
    headers: { 'content-type': 'application/json' },
  };
}

function stripSdkMetadata(obj: unknown): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj;
  const { $metadata: _meta, ...rest } = obj as Record<string, unknown>;
  return rest;
}

function errorResponse(statusCode: number, message: string): ServiceIntegrationResult {
  return {
    statusCode,
    body: JSON.stringify({ message }),
    headers: { 'content-type': 'application/json' },
  };
}

/**
 * The result is a served response body: non-service error messages can carry credential_process
 * command lines and must stay withheld.
 */
function isHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value < 600;
}

function translateSdkError(subtype: SupportedSubtype, err: unknown): ServiceIntegrationResult {
  if (err instanceof ServiceIntegrationRequestError) {
    return {
      statusCode: err.statusCode,
      body: JSON.stringify({ message: err.message, code: err.name }),
      headers: { 'content-type': 'application/json' },
    };
  }
  if (err && typeof err === 'object') {
    const e = err as {
      name?: string;
      message?: string;
      $metadata?: { httpStatusCode?: number };
      statusCode?: number;
    };
    // Range-check both: $metadata can hold parsed response-body keys, and a non-integer
    // res.statusCode throws ERR_HTTP_INVALID_STATUS_CODE.
    const status = isHttpStatus(e.statusCode)
      ? e.statusCode
      : isHttpStatus(e.$metadata?.httpStatusCode)
        ? e.$metadata.httpStatusCode
        : 500;
    const body = {
      // Keep the error name out of `message` (`code` carries it; clients parse `message`). A
      // service-exception-shaped throw may not extend Error.
      message: isAwsServiceException(err)
        ? sanitizeServiceExceptionMessage(
            typeof e.message === 'string' ? e.message : stringifyThrown(err)
          )
        : describeAwsFailureForWarn(err, `${subtype} service integration`),
      code: clampErrorName(err),
    };
    logger.debug(`[${subtype}] SDK error (${status}): ${stringifyValue(body)}`);
    return {
      statusCode: status,
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    };
  }
  return errorResponse(
    500,
    `Unexpected error invoking ${subtype}: ${describeAwsFailureForWarn(
      err,
      `${subtype} service integration`
    )}`
  );
}

export function applyResponseParameters(
  base: ServiceIntegrationResult,
  responseParameters: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  responseCtx: ResponseParameterContext
): ServiceIntegrationResult {
  if (!responseParameters) return base;
  const overlay =
    responseParameters[String(base.statusCode)] ?? responseParameters['default'] ?? undefined;
  if (!overlay) return base;

  let statusCode = base.statusCode;
  const headers: Record<string, string> = { ...base.headers };
  for (const [key, value] of Object.entries(overlay)) {
    if (typeof value !== 'string') continue;
    const resolved = resolveResponseValue(value, responseCtx, base);
    if (key === 'overwrite:statuscode') {
      const next = Number(resolved);
      if (Number.isInteger(next) && next >= 100 && next < 600) statusCode = next;
      continue;
    }
    const headerMatch = /^(append|overwrite|remove):header\.(.+)$/i.exec(key);
    if (!headerMatch || !headerMatch[1] || !headerMatch[2]) {
      logger.warn(
        `ResponseParameters: key ${displayIdent(key)} does not match the expected shape ` +
          `'(append|overwrite|remove):header.<name>' or 'overwrite:statuscode'; ` +
          `the value was dropped. Check for typos (e.g. 'appen:' vs 'append:').`
      );
      continue;
    }
    const op = headerMatch[1].toLowerCase();
    const name = headerMatch[2].toLowerCase();
    if (isReservedHeader(name)) {
      logger.warn(
        `ResponseParameters: header ${displayIdent(name)} is reserved by API Gateway and was skipped`
      );
      continue;
    }
    if (op === 'remove') {
      delete headers[name];
    } else if (op === 'overwrite') {
      headers[name] = resolved;
    } else if (op === 'append') {
      headers[name] = headers[name] ? `${headers[name]},${resolved}` : resolved;
    }
  }
  return { statusCode, body: base.body, headers };
}

export interface ResponseParameterContext {
  context: Readonly<Record<string, string>>;
  stageVariables: Readonly<Record<string, string>>;
}

function resolveResponseValue(
  value: string,
  ctx: ResponseParameterContext,
  base: ServiceIntegrationResult
): string {
  if (value.startsWith('$') && !value.includes('${')) {
    const r = resolveSingleResponseRef(value, ctx, base);
    return r !== undefined ? r : value;
  }
  if (value.includes('${')) {
    let out = '';
    let i = 0;
    while (i < value.length) {
      const next = value.indexOf('${', i);
      if (next === -1) {
        out += value.slice(i);
        break;
      }
      out += value.slice(i, next);
      const end = value.indexOf('}', next + 2);
      if (end === -1) return value;
      const inner = value.slice(next + 2, end);
      const r = resolveSingleResponseRef('$' + inner, ctx, base);
      out += r ?? '';
      i = end + 1;
    }
    return out;
  }
  return value;
}

function resolveSingleResponseRef(
  ref: string,
  ctx: ResponseParameterContext,
  base: ServiceIntegrationResult
): string | undefined {
  if (ref.startsWith('$response.header.')) {
    const name = ref.substring('$response.header.'.length).toLowerCase();
    return base.headers[name] ?? '';
  }
  if (ref.startsWith('$context.')) {
    return ctx.context[ref.substring('$context.'.length)] ?? '';
  }
  if (ref.startsWith('$stageVariables.')) {
    return ctx.stageVariables[ref.substring('$stageVariables.'.length)] ?? '';
  }
  return undefined;
}

const RESERVED_HEADER_PREFIXES: readonly string[] = [
  'access-control-',
  'apigw-',
  'x-amz-',
  'x-amzn-',
];

const RESERVED_HEADER_EXACT: readonly string[] = [
  'authorization',
  'connection',
  'content-encoding',
  'content-length',
  'content-location',
  'forwarded',
  'keep-alive',
  'origin',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'via',
];

function isReservedHeader(lowerName: string): boolean {
  if (RESERVED_HEADER_EXACT.includes(lowerName)) return true;
  return RESERVED_HEADER_PREFIXES.some((p) => lowerName.startsWith(p));
}
