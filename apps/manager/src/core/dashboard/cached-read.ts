import type { DashboardSection } from './types.ts';

export function available<T>(data: T, at: number): DashboardSection<T> {
  return { state: 'ok', data, updatedAt: new Date(at).toISOString(), error: '' };
}
export function unavailable<T>(error: string): DashboardSection<T> {
  return { state: 'unavailable', data: null, updatedAt: null, error };
}
export function forbidden<T>(): DashboardSection<T> {
  return { state: 'forbidden', data: null, updatedAt: null, error: '' };
}

/**
 * Bounded latency without unbounded background work. After a timeout the same
 * resolved failure remains in flight until the underlying IO actually settles.
 * Refreshing a hung filesystem/Docker source cannot start more pending reads.
 */
export class CachedRead<T> {
  #fetch: (signal: AbortSignal) => Promise<T>;
  #now: () => number;
  #ttl: number;
  #timeout: number;
  #error: string;
  #cached: { at: number; section: DashboardSection<T> } | undefined;
  #inflight: Promise<DashboardSection<T>> | undefined;
  constructor(fetch: (signal: AbortSignal) => Promise<T>, options: { now: () => number; ttl: number; timeout: number; error: string }) {
    this.#fetch = fetch; this.#now = options.now; this.#ttl = options.ttl; this.#timeout = options.timeout; this.#error = options.error;
  }
  get(): Promise<DashboardSection<T>> {
    if (this.#inflight) return this.#inflight;
    if (this.#cached && this.#now() - this.#cached.at >= 0 && this.#now() - this.#cached.at < this.#ttl) return Promise.resolve(this.#cached.section);
    const abort = new AbortController();
    let resolve!: (section: DashboardSection<T>) => void;
    const result = new Promise<DashboardSection<T>>(done => { resolve = done; });
    this.#inflight = result;
    const settle = (section: DashboardSection<T>) => {
      this.#cached = { at: this.#now(), section };
      resolve(section);
    };
    const timer = setTimeout(() => { settle(unavailable(this.#error)); abort.abort(); }, this.#timeout);
    void Promise.resolve().then(() => this.#fetch(abort.signal)).then(
      data => settle(available(data, this.#now())),
      () => settle(unavailable(this.#error)),
    ).finally(() => { clearTimeout(timer); this.#inflight = undefined; });
    return result;
  }
}
