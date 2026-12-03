/**
 * Key-value store used to checkpoint expensive LLM results.
 *
 * If a run crashes, the tab is closed or the network drops, a re-run reuses
 * every chunk that was already processed, so the user never pays twice and
 * long jobs effectively resume where they stopped.
 */
export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryStore implements KeyValueStore {
  private map = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.map.get(key) as T | undefined;
  }
  async set<T>(key: string, value: T) {
    this.map.set(key, value);
  }
  async clear() {
    this.map.clear();
  }
}

/** A store that never fails: storage errors (quota, private mode) only disable caching. */
export class SafeStore implements KeyValueStore {
  constructor(
    private inner: KeyValueStore,
    private onError?: (e: unknown) => void,
  ) {}
  async get<T>(key: string) {
    try {
      return await this.inner.get<T>(key);
    } catch (e) {
      this.onError?.(e);
      return undefined;
    }
  }
  async set<T>(key: string, value: T) {
    try {
      await this.inner.set(key, value);
    } catch (e) {
      this.onError?.(e);
    }
  }
  async clear() {
    try {
      await this.inner.clear();
    } catch (e) {
      this.onError?.(e);
    }
  }
}
