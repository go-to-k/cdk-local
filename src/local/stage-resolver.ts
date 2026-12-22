import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { pickRefLogicalId } from './intrinsic-utils.js';
import type { DiscoveredRoute } from './route-discovery.js';

export interface ResolvedStage {
  stageLogicalId: string;
  stageName: string;
  apiVersion: 'v1' | 'v2';
  variables: Record<string, string> | null;
}

export function buildStageMap(
  template: CloudFormationTemplate,
  stageOverride?: string
): Map<string, ResolvedStage> {
  const out = new Map<string, ResolvedStage>();
  const resources = template.Resources ?? {};

  const restStagesByApi = new Map<string, Array<{ id: string; resource: TemplateResource }>>();
  const v2StagesByApi = new Map<string, Array<{ id: string; resource: TemplateResource }>>();

  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type === 'AWS::ApiGateway::Stage') {
      const apiId = pickRefLogicalId((resource.Properties ?? {})['RestApiId']);
      if (apiId) appendByApi(restStagesByApi, apiId, logicalId, resource);
    } else if (resource.Type === 'AWS::ApiGatewayV2::Stage') {
      const apiId = pickRefLogicalId((resource.Properties ?? {})['ApiId']);
      if (apiId) appendByApi(v2StagesByApi, apiId, logicalId, resource);
    }
  }

  for (const [apiId, stages] of restStagesByApi) {
    const picked = pickStage(stages, stageOverride);
    if (picked) out.set(apiId, toResolvedStage(picked, 'v1'));
  }
  for (const [apiId, stages] of v2StagesByApi) {
    const picked = pickStage(stages, stageOverride);
    if (picked) out.set(apiId, toResolvedStage(picked, 'v2'));
  }

  return out;
}

function appendByApi(
  bucket: Map<string, Array<{ id: string; resource: TemplateResource }>>,
  apiId: string,
  stageId: string,
  resource: TemplateResource
): void {
  const list = bucket.get(apiId) ?? [];
  list.push({ id: stageId, resource });
  bucket.set(apiId, list);
}

function pickStage(
  stages: Array<{ id: string; resource: TemplateResource }>,
  stageOverride: string | undefined
): { id: string; resource: TemplateResource } | undefined {
  if (stages.length === 0) return undefined;
  if (stageOverride) {
    for (const s of stages) {
      const props = s.resource.Properties ?? {};
      if (props['StageName'] === stageOverride) return s;
    }
    return undefined;
  }
  return stages[0];
}

function toResolvedStage(
  stage: { id: string; resource: TemplateResource },
  apiVersion: 'v1' | 'v2'
): ResolvedStage {
  const props = stage.resource.Properties ?? {};
  const stageName = typeof props['StageName'] === 'string' ? props['StageName'] : '$default';
  const rawVars = apiVersion === 'v1' ? props['Variables'] : props['StageVariables'];
  let variables: Record<string, string> | null = null;
  if (rawVars && typeof rawVars === 'object' && !Array.isArray(rawVars)) {
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawVars as Record<string, unknown>)) {
      if (typeof v === 'string') {
        map[k] = v;
      }
    }
    variables = Object.keys(map).length > 0 ? map : null;
  }
  return { stageLogicalId: stage.id, stageName, apiVersion, variables };
}

export function attachStageContext(
  routes: DiscoveredRoute[],
  stageMap: Map<string, ResolvedStage>
): void {
  for (const route of routes) {
    if (!route.apiLogicalId) {
      route.stageVariables = null;
      continue;
    }
    const stage = stageMap.get(route.apiLogicalId);
    if (!stage) {
      route.stageVariables = null;
      continue;
    }
    route.stageVariables = stage.variables;
    route.stage = stage.stageName;
  }
}
