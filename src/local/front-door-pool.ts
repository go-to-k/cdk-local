export interface FrontDoorEndpoint {
  host: string;
  port: number;
}

interface PoolEntry extends FrontDoorEndpoint {
  ownerKey: string;
}

export class FrontDoorEndpointPool {
  private entries: PoolEntry[] = [];
  private cursor = 0;

  register(ownerKey: string, endpoint: FrontDoorEndpoint): void {
    if (!ownerKey) throw new Error('FrontDoorEndpointPool.register: ownerKey must be non-empty.');
    const next = this.entries.filter((e) => e.ownerKey !== ownerKey);
    next.push({ ownerKey, host: endpoint.host, port: endpoint.port });
    this.entries = next;
  }

  unregister(ownerKey: string): boolean {
    const next = this.entries.filter((e) => e.ownerKey !== ownerKey);
    const removed = next.length !== this.entries.length;
    this.entries = next;
    return removed;
  }

  next(): FrontDoorEndpoint | undefined {
    if (this.entries.length === 0) return undefined;
    const entry = this.entries[this.cursor % this.entries.length]!;
    this.cursor = (this.cursor + 1) % Number.MAX_SAFE_INTEGER;
    return { host: entry.host, port: entry.port };
  }

  list(): ReadonlyArray<FrontDoorEndpoint> {
    return this.entries.map((e) => ({ host: e.host, port: e.port }));
  }

  size(): number {
    return this.entries.length;
  }
}
