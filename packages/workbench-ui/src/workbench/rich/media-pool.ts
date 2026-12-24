// Object URLs are held by individual consumers. Only the latest version of a resource can stay warm.
interface PoolEntry {
  key: string;
  scopeKey: string;
  url: string;
  blob: Blob;
  refs: number;
}

const GRACE_MS = 30_000;

class ObjectUrlPool {
  private readonly latest = new Map<string, PoolEntry>();
  private readonly leased = new Map<string, PoolEntry>();
  private readonly idle = new Map<PoolEntry, number>();
  private readonly dropListeners = new Set<(url: string) => void>();
  private idleBytes = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;

  onDrop(listener: (url: string) => void): () => void {
    this.dropListeners.add(listener);
    return () => {
      this.dropListeners.delete(listener);
    };
  }

  peek(key: string): string | null;
  peek(scopeKey: string, key: string): string | null;
  peek(scopeKeyOrFullKey: string, key?: string): string | null {
    return this.latest.get(key === undefined ? scopeKeyOrFullKey : `${scopeKeyOrFullKey}|${key}`)?.url ?? null;
  }

  /** Read-only check returning a warm URL only when the pooled latest entry matches the exact Blob. */
  peekBlob(scopeKey: string, key: string, blob: Blob): string | null {
    const entry = this.latest.get(`${scopeKey}|${key}`);
    return entry?.blob === blob ? entry.url : null;
  }

  /** Reuse the original bytes while the caller holds this URL. */
  leasedBlob(url: string): Blob | undefined {
    const entry = this.leased.get(url);
    return entry?.refs ? entry.blob : undefined;
  }

  isLeased(url: string): boolean {
    return (this.leased.get(url)?.refs ?? 0) > 0;
  }

  private removeIdle(entry: PoolEntry): void {
    if (!this.idle.delete(entry)) return;
    this.idleBytes -= entry.blob.size;
    if (!this.idle.size && this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }

  private scheduleExpiry(): void {
    if (this.expiryTimer !== undefined) return;
    const deadline = this.idle.values().next().value;
    if (deadline === undefined) return;
    const delay = Math.ceil(deadline - performance.now());
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      const now = performance.now();
      for (const [entry, expiresAt] of this.idle) {
        if (expiresAt > now) break;
        this.drop(entry);
      }
      this.scheduleExpiry();
    }, delay);
  }

  private drop(entry: PoolEntry): void {
    this.removeIdle(entry);
    if (this.latest.get(entry.key) === entry) this.latest.delete(entry.key);
    this.leased.delete(entry.url);
    for (const listener of this.dropListeners) {
      listener(entry.url);
    }
    URL.revokeObjectURL(entry.url);
  }

  retain(scopeKey: string, key: string): string | null {
    const entry = this.latest.get(`${scopeKey}|${key}`);
    return entry ? this.retainEntry(entry) : null;
  }

  private retainEntry(entry: PoolEntry): string {
    this.removeIdle(entry);
    entry.refs++;
    return entry.url;
  }

  acquire(scopeKey: string, key: string, blob: Blob): string {
    const fullKey = `${scopeKey}|${key}`;
    const existing = this.latest.get(fullKey);
    if (existing?.blob === blob) return this.retainEntry(existing);
    const url = URL.createObjectURL(blob);
    if (existing?.refs === 0) this.drop(existing);
    const entry = { key: fullKey, scopeKey, url, blob, refs: 1 };
    this.latest.set(fullKey, entry);
    this.leased.set(url, entry);
    return url;
  }

  /** Release the version this consumer acquired, even if the file has since been refreshed. */
  release(url: string): void {
    const entry = this.leased.get(url);
    if (!entry || entry.refs === 0) return;
    entry.refs--;
    if (entry.refs > 0) return;
    const compact = typeof window !== "undefined" && window.innerWidth < 720;
    const maxBytes = (compact ? 16 : 48) * 1024 * 1024;
    if (this.latest.get(entry.key) !== entry || entry.blob.size > maxBytes) {
      this.drop(entry);
      return;
    }
    this.idle.set(entry, performance.now() + GRACE_MS);
    this.idleBytes += entry.blob.size;
    for (const oldest of this.idle.keys()) {
      if (this.idleBytes <= maxBytes && this.latest.size <= (compact ? 48 : 128)) break;
      this.drop(oldest);
    }
    this.scheduleExpiry();
  }

  purgeScope(scopeKey: string): void {
    for (const entry of this.leased.values()) {
      if (scopeKey === "*" || entry.scopeKey === scopeKey) this.drop(entry);
    }
  }

  trimUnused(): void {
    for (const entry of this.idle.keys()) this.drop(entry);
  }
}

export const mediaUrlPool = new ObjectUrlPool();
