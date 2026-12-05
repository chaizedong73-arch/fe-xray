/** Maximum number of named baselines the MCP server keeps in memory. */
export const MAX_MCP_BASELINES = 20;

/**
 * Small insertion-ordered LRU map: `get` refreshes recency and `set` evicts the
 * least-recently-used entries beyond `maxEntries`.
 */
export class BoundedLruMap<K, V> {
  private readonly map = new Map<K, V>();

  constructor(readonly maxEntries: number) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`BoundedLruMap maxEntries must be a positive integer (got ${maxEntries})`);
    }
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): this {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
    return this;
  }

  keys(): K[] {
    return [...this.map.keys()];
  }
}
