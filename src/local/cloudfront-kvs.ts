import { readFileSync } from 'node:fs';
import { displayIdent } from '../utils/ident-display.js';

export interface KvsDataSource {
  readonly label: string;
  readonly kvsId?: string;
  getValue(key: string): Promise<string | undefined>;
}

export interface CloudFrontKvsHandle {
  /**
   * get() rejects on a missing key, as the deployed runtime does; format defaults to the raw
   * string.
   */
  get(key: string, options?: { format?: 'string' | 'json' }): Promise<unknown>;
  exists(key: string): Promise<boolean>;
  meta(): Promise<never>;
  count(): Promise<never>;
}

export interface CloudFrontModule {
  kvs(kvsId?: string): CloudFrontKvsHandle;
}

export function createCloudFrontModule(sources: readonly KvsDataSource[]): CloudFrontModule {
  return {
    kvs(kvsId?: string): CloudFrontKvsHandle {
      return makeHandle(pickSource(sources, kvsId));
    },
  };
}

/** cf.kvs() itself must not throw, since it can run at module eval; the handle's methods reject. */
export function createUnboundCloudFrontModule(functionLogicalId: string): CloudFrontModule {
  const fail = (): Promise<never> =>
    Promise.reject(
      new Error(
        `CloudFront Function ${displayIdent(functionLogicalId)} reads from a KeyValueStore (cf.kvs()), but no ` +
          'KeyValueStore binding is available locally. Pass --from-cfn-stack to read the deployed ' +
          'store, or --kvs-file <id>=<file.json> to back it with a local JSON map.'
      )
    );
  const handle: CloudFrontKvsHandle = {
    get: () => fail(),
    exists: () => fail(),
    meta: () => fail(),
    count: () => fail(),
  };
  return { kvs: () => handle };
}

function pickSource(sources: readonly KvsDataSource[], kvsId: string | undefined): KvsDataSource {
  if (sources.length === 0) {
    throw new Error('cf.kvs(): no KeyValueStore is associated with this function.');
  }
  if (kvsId === undefined) return sources[0]!;
  const byId = sources.find((s) => s.kvsId === kvsId);
  if (byId) return byId;
  if (sources.length === 1) return sources[0]!;
  throw new Error(
    `cf.kvs(${displayIdent(kvsId)}): no associated KeyValueStore matches this id locally ` +
      `(associated: ${sources.map((s) => s.kvsId ?? s.label).join(', ')}).`
  );
}

function makeHandle(source: KvsDataSource): CloudFrontKvsHandle {
  return {
    async get(key: string, options?: { format?: 'string' | 'json' }): Promise<unknown> {
      const value = await source.getValue(key);
      if (value === undefined) {
        throw new Error(`cf.kvs().get(${displayIdent(key)}): key not found in ${source.label}.`);
      }
      if (options?.format === 'json') {
        try {
          return JSON.parse(value) as unknown;
        } catch (err) {
          throw new Error(
            `cf.kvs().get(${displayIdent(key)}, { format: 'json' }): value is not valid JSON: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
      return value;
    },
    async exists(key: string): Promise<boolean> {
      return (await source.getValue(key)) !== undefined;
    },
    meta(): Promise<never> {
      return Promise.reject(
        new Error(
          'cf.kvs().meta() is not reproduced locally by cdkl start-cloudfront (only get / exists are supported).'
        )
      );
    },
    count(): Promise<never> {
      return Promise.reject(
        new Error(
          'cf.kvs().count() is not reproduced locally by cdkl start-cloudfront (only get / exists are supported).'
        )
      );
    },
  };
}

export function createLocalFileKvsDataSource(args: {
  id: string;
  filePath: string;
}): KvsDataSource {
  let raw: string;
  try {
    raw = readFileSync(args.filePath, 'utf-8');
  } catch (err) {
    throw new Error(
      `--kvs-file '${args.id}=${args.filePath}': could not read the file: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `--kvs-file '${args.id}=${args.filePath}': not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `--kvs-file '${args.id}=${args.filePath}': expected a JSON object of key -> value entries.`
    );
  }
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    map.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return {
    label: `file:${args.filePath}`,
    kvsId: args.id,
    getValue: (key: string): Promise<string | undefined> => Promise.resolve(map.get(key)),
  };
}
