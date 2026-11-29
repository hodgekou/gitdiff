// Least-recently-used cache bounded by entry count and/or by a total "size" (any unit the caller picks,
// usually estimated bytes). Map iteration order is insertion order, so the first key is the oldest.

export interface LruOptions<K, V> {
  /** maximum number of entries (default: unbounded) */
  maxEntries?: number;
  /** maximum sum of sizeOf() over all entries (default: unbounded) */
  maxSize?: number;
  /** size of one entry (default 1); must be a finite number ≥ 0 */
  sizeOf?: (value: V, key: K) => number;
}

export class Lru<K, V> {
  private readonly map = new Map<K, { v: V; size: number }>();
  private total = 0;
  private readonly maxEntries: number;
  private readonly maxSize: number;
  private readonly sizeOf: (value: V, key: K) => number;

  constructor(opts: LruOptions<K, V> = {}) {
    this.maxEntries = opts.maxEntries ?? Infinity;
    this.maxSize = opts.maxSize ?? Infinity;
    this.sizeOf = opts.sizeOf ?? (() => 1);
  }

  /** Value for `key`, marking it as most recently used. */
  get(key: K): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.v;
  }

  /** Value for `key` without changing its recency. */
  peek(key: K): V | undefined {
    return this.map.get(key)?.v;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  /**
   * Store `value` as the most recently used entry and evict the oldest entries until both limits hold.
   * A value bigger than `maxSize` on its own is not stored (any previous value for `key` is dropped);
   * returns whether it was stored.
   */
  set(key: K, value: V): boolean {
    this.delete(key);
    const raw = this.sizeOf(value, key);
    const size = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (size > this.maxSize || this.maxEntries <= 0) return false;
    this.map.set(key, { v: value, size });
    this.total += size;
    this.evict();
    return true;
  }

  delete(key: K): boolean {
    const e = this.map.get(key);
    if (!e) return false;
    this.map.delete(key);
    this.total -= e.size;
    return true;
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }

  /** number of entries */
  get size(): number {
    return this.map.size;
  }

  /** sum of the entry sizes */
  get totalSize(): number {
    return this.total;
  }

  /** keys from least to most recently used */
  keys(): IterableIterator<K> {
    return this.map.keys();
  }

  private evict() {
    while (this.map.size > this.maxEntries || this.total > this.maxSize) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
    if (this.map.size === 0) this.total = 0; // no float drift once empty
  }
}
