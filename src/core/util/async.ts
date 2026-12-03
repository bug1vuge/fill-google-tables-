import { CancelledError, throwIfAborted } from './errors';

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new CancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Minimal concurrency limiter (a dependency-free `p-limit`).
 * Tasks queued after `signal` aborts are rejected without running.
 */
export function createLimiter(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= concurrency) return;
    const run = queue.shift();
    if (run) run();
  };
  return function limit<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        Promise.resolve()
          .then(() => {
            throwIfAborted(signal);
            return task();
          })
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      };
      queue.push(run);
      next();
    });
  };
}

export interface RetryOptions {
  retries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** Return false to stop retrying (error is rethrown immediately). */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Explicit delay requested by the server (e.g. Retry-After), in ms. */
  delayFor?: (error: unknown) => number | undefined;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/** Exponential backoff with full jitter. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const base = opts.baseDelayMs ?? 1000;
  const max = opts.maxDelayMs ?? 30_000;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(opts.signal);
    try {
      return await fn(attempt);
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      const canRetry = attempt < opts.retries && (opts.shouldRetry?.(e, attempt) ?? true);
      if (!canRetry) throw e;
      const delay = opts.delayFor?.(e) ?? Math.random() * Math.min(max, base * 2 ** attempt);
      opts.onRetry?.(e, attempt + 1, delay);
      await sleep(delay, opts.signal);
    }
  }
}

/** Runs `fn` over `items` with bounded concurrency, collecting per-item outcomes. */
export async function mapSettled<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const limit = createLimiter(concurrency);
  return Promise.all(
    items.map((item, i) =>
      limit(() => fn(item, i), signal).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => {
          if (error instanceof CancelledError) throw error;
          return { ok: false as const, error };
        },
      ),
    ),
  );
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
