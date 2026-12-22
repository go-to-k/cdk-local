import { getLogger } from '../utils/logger.js';
import { displayIdent } from '../utils/ident-display.js';

export interface RegisteredEndpoint {
  ip: string;
  port: number;
  ownerKey: string;
}

export interface RegistrationHandle {
  readonly fqdn: string;
  readonly ownerKey: string;
}

interface RegistryEntry {
  namespace: string;
  discoveryName: string;
  endpoint: RegisteredEndpoint;
}

export interface RegistryListing {
  namespace: string;
  discoveryName: string;
  endpoints: ReadonlyArray<RegisteredEndpoint>;
  isAlias: boolean;
}

export class CloudMapRegistry {
  private readonly byFqdn: Map<string, RegistryEntry[]> = new Map();
  /** Aliases are first-wins: a later bind to a different fqdn is ignored with a warning. */
  private readonly aliasIndex: Map<string, string> = new Map();

  register(
    namespace: string,
    discoveryName: string,
    endpoint: RegisteredEndpoint
  ): RegistrationHandle {
    if (!namespace) {
      throw new Error('CloudMapRegistry.register: namespace must be a non-empty string.');
    }
    if (!discoveryName) {
      throw new Error('CloudMapRegistry.register: discoveryName must be a non-empty string.');
    }
    const fqdn = `${discoveryName}.${namespace}`;
    const entries = this.byFqdn.get(fqdn) ?? [];
    const filtered = entries.filter((e) => e.endpoint.ownerKey !== endpoint.ownerKey);
    filtered.push({ namespace, discoveryName, endpoint });
    this.byFqdn.set(fqdn, filtered);
    return { fqdn, ownerKey: endpoint.ownerKey };
  }

  registerAlias(alias: string, targetFqdn: string): void {
    if (!alias) {
      throw new Error('CloudMapRegistry.registerAlias: alias must be a non-empty string.');
    }
    if (!targetFqdn) {
      throw new Error('CloudMapRegistry.registerAlias: targetFqdn must be a non-empty string.');
    }
    const existing = this.aliasIndex.get(alias);
    if (existing !== undefined) {
      if (existing === targetFqdn) return;
      getLogger()
        .child('cloud-map-registry')
        .warn(
          `ClientAlias DnsName collision: ${displayIdent(alias)} was already mapped to ${displayIdent(existing)}; ` +
            `keeping first-wins binding and ignoring new mapping to ${displayIdent(targetFqdn)}. ` +
            'Likely cause: two Service Connect services declared the same ClientAlias.DnsName.'
        );
      return;
    }
    this.aliasIndex.set(alias, targetFqdn);
  }

  unregister(handle: RegistrationHandle): boolean {
    const entries = this.byFqdn.get(handle.fqdn);
    if (!entries) return false;
    const filtered = entries.filter((e) => e.endpoint.ownerKey !== handle.ownerKey);
    if (filtered.length === entries.length) return false;
    if (filtered.length === 0) this.byFqdn.delete(handle.fqdn);
    else this.byFqdn.set(handle.fqdn, filtered);
    return true;
  }

  unregisterByOwner(ownerKeyPrefix: string): number {
    let removed = 0;
    for (const [fqdn, entries] of [...this.byFqdn.entries()]) {
      const filtered = entries.filter((e) => !e.endpoint.ownerKey.startsWith(ownerKeyPrefix));
      removed += entries.length - filtered.length;
      if (filtered.length === 0) this.byFqdn.delete(fqdn);
      else this.byFqdn.set(fqdn, filtered);
    }
    return removed;
  }

  lookup(namespace: string, discoveryName: string): ReadonlyArray<RegisteredEndpoint> | undefined {
    const fqdn = `${discoveryName}.${namespace}`;
    const entries = this.byFqdn.get(fqdn);
    if (!entries || entries.length === 0) return undefined;
    return entries.map((e) => e.endpoint);
  }

  lookupAlias(alias: string): ReadonlyArray<RegisteredEndpoint> | undefined {
    const fqdn = this.aliasIndex.get(alias);
    if (!fqdn) return undefined;
    const entries = this.byFqdn.get(fqdn);
    if (!entries || entries.length === 0) return undefined;
    return entries.map((e) => e.endpoint);
  }

  /** Emit one --add-host per name (first endpoint): docker cannot round-robin duplicate names. */
  buildAddHostFlags(excludeOwnerKeyPrefix?: string): string[] {
    const flags: string[] = [];
    const seen = new Set<string>();
    // Add fqdn entries before aliases so an alias of the same name never shadows a fully-qualified
    // one.
    for (const [fqdn, entries] of this.byFqdn.entries()) {
      const candidate = entries.find(
        (e) => !excludeOwnerKeyPrefix || !e.endpoint.ownerKey.startsWith(excludeOwnerKeyPrefix)
      );
      if (!candidate) continue;
      if (seen.has(fqdn)) continue;
      flags.push('--add-host', `${fqdn}:${candidate.endpoint.ip}`);
      seen.add(fqdn);
    }
    for (const [alias, targetFqdn] of this.aliasIndex.entries()) {
      if (seen.has(alias)) continue;
      const entries = this.byFqdn.get(targetFqdn);
      if (!entries || entries.length === 0) continue;
      const candidate = entries.find(
        (e) => !excludeOwnerKeyPrefix || !e.endpoint.ownerKey.startsWith(excludeOwnerKeyPrefix)
      );
      if (!candidate) continue;
      flags.push('--add-host', `${alias}:${candidate.endpoint.ip}`);
      seen.add(alias);
    }
    return flags;
  }

  list(): ReadonlyArray<RegistryListing> {
    const out: RegistryListing[] = [];
    for (const [, entries] of this.byFqdn.entries()) {
      if (entries.length === 0) continue;
      const first = entries[0]!;
      out.push({
        namespace: first.namespace,
        discoveryName: first.discoveryName,
        endpoints: entries.map((e) => e.endpoint),
        isAlias: false,
      });
    }
    for (const [alias, fqdn] of this.aliasIndex.entries()) {
      const entries = this.byFqdn.get(fqdn);
      if (!entries || entries.length === 0) continue;
      out.push({
        namespace: '',
        discoveryName: alias,
        endpoints: entries.map((e) => e.endpoint),
        isAlias: true,
      });
    }
    return out;
  }

  isEmpty(): boolean {
    return this.byFqdn.size === 0;
  }
}
