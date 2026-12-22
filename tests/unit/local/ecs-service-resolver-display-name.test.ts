import { describe, it, expect } from 'vite-plus/test';
import {
  deriveServiceDisplayName,
  extractServiceProperties,
} from '../../../src/local/ecs-service-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { TemplateResource } from '../../../src/types/resource.js';

describe('deriveServiceDisplayName', () => {
  it('returns the explicit CFn ServiceName when set (tier 1 wins over everything)', () => {
    const out = deriveServiceDisplayName(
      'Backend',
      'BackendApi5F9D8C32',
      { 'aws:cdk:path': 'AppStack/Whatever/Resource' }
    );
    expect(out).toBe('Backend');
  });

  it('strips trailing CDK-internal segments (/Service, /Resource, /Default) from the cdk-path tail', () => {
    expect(
      deriveServiceDisplayName(undefined, 'BackendApi5F9D8C32', {
        'aws:cdk:path': 'AppStack/BackendApi/Service',
      })
    ).toBe('BackendApi');
    expect(
      deriveServiceDisplayName(undefined, 'BackendApi5F9D8C32', {
        'aws:cdk:path': 'AppStack/BackendApi/Resource',
      })
    ).toBe('BackendApi');
    expect(
      deriveServiceDisplayName(undefined, 'BackendApi5F9D8C32', {
        'aws:cdk:path': 'AppStack/BackendApi/Default',
      })
    ).toBe('BackendApi');
  });

  it('strips MULTIPLE trailing CDK-internal segments (e.g. /Service/Resource)', () => {
    expect(
      deriveServiceDisplayName(undefined, 'BackendApi5F9D8C32', {
        'aws:cdk:path': 'AppStack/BackendApi/Service/Resource',
      })
    ).toBe('BackendApi');
  });

  it('returns the construct id when the cdk-path ends in the construct id itself (no internal suffix)', () => {
    expect(
      deriveServiceDisplayName(undefined, 'BackendApi5F9D8C32', {
        'aws:cdk:path': 'AppStack/BackendApi',
      })
    ).toBe('BackendApi');
  });

  it('falls back to the serviceLogicalId when there is NO ServiceName AND NO Metadata cdk-path (synthetic / hand-rolled CFn)', () => {
    expect(deriveServiceDisplayName(undefined, 'BackendApi', undefined)).toBe('BackendApi');
    expect(deriveServiceDisplayName(undefined, 'BackendApi', {})).toBe('BackendApi');
    expect(deriveServiceDisplayName(undefined, 'BackendApi', { 'aws:cdk:path': '' })).toBe(
      'BackendApi'
    );
  });

  it('ignores non-string ServiceName (Ref / Fn::Sub intrinsics) and falls back to the next tier', () => {
    expect(
      deriveServiceDisplayName({ Ref: 'WhoKnows' }, 'BackendApi5F9D8C32', {
        'aws:cdk:path': 'AppStack/BackendApi/Service',
      })
    ).toBe('BackendApi');
  });
});

describe('extractServiceProperties populates serviceDisplayName', () => {
  function stackWithService(opts: {
    serviceName?: string;
    cdkPath?: string;
  }): { stack: StackInfo; resource: TemplateResource } {
    const taskDef: TemplateResource = {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        Family: 'web',
        NetworkMode: 'awsvpc',
        ContainerDefinitions: [
          { Name: 'web', Image: 'public.ecr.aws/docker/library/nginx:1.27' },
        ],
      },
    };
    const props: Record<string, unknown> = {
      TaskDefinition: { Ref: 'WebTaskDef' },
      DesiredCount: 1,
    };
    if (opts.serviceName !== undefined) props['ServiceName'] = opts.serviceName;
    const service: TemplateResource = {
      Type: 'AWS::ECS::Service',
      Properties: props,
    };
    if (opts.cdkPath !== undefined) {
      service.Metadata = { 'aws:cdk:path': opts.cdkPath };
    }
    const stack = {
      stackName: 'S',
      template: {
        Resources: {
          WebTaskDef: taskDef,
          BackendApi5F9D8C32: service,
        },
      },
    } as unknown as StackInfo;
    return { stack, resource: service };
  }

  it('explicit ServiceName wins over cdk-path', () => {
    const { stack, resource } = stackWithService({
      serviceName: 'BackendExplicit',
      cdkPath: 'S/BackendApi/Service',
    });
    const out = extractServiceProperties(stack, 'BackendApi5F9D8C32', resource, [stack]);
    expect(out.serviceDisplayName).toBe('BackendExplicit');
    expect(out.serviceName).toBe('BackendExplicit');
  });

  it('falls through to cdk-path when no explicit ServiceName', () => {
    const { stack, resource } = stackWithService({ cdkPath: 'S/BackendApi/Service' });
    const out = extractServiceProperties(stack, 'BackendApi5F9D8C32', resource, [stack]);
    expect(out.serviceDisplayName).toBe('BackendApi');
    expect(out.serviceName).toBe('BackendApi5F9D8C32');
  });

  it('falls through to logicalId when neither is available', () => {
    const { stack, resource } = stackWithService({});
    const out = extractServiceProperties(stack, 'BackendApi5F9D8C32', resource, [stack]);
    expect(out.serviceDisplayName).toBe('BackendApi5F9D8C32');
    expect(out.serviceName).toBe('BackendApi5F9D8C32');
  });
});
