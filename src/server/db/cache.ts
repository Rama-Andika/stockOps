/** Short-TTL in-memory cache for expensive aggregates (e.g. total received per PO item). */

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

const store = new Map<string, CacheEntry<unknown>>()

/**
 * Computations that are running right now, by key. A caller that arrives while one is running
 * waits for THAT answer instead of starting an identical query: without this, every request that
 * meets an expired key (a shift starting, twenty devices downloading at once) runs the whole
 * aggregate itself, and the copies together hold most of the connection pool.
 */
const inFlight = new Map<string, Promise<unknown>>()

/**
 * Bumped by every invalidation. A computation that started before an invalidation answers its own
 * callers but never stores its result: it may have read data from before the change that caused
 * the invalidation (a push that just committed), and storing it would keep that old figure for a
 * whole TTL. The price is that an invalidation also stops caching of OTHER keys that were being
 * computed at that moment, which only costs one extra computation.
 */
let generation = 0

export async function memoize<T>(
  key: string,
  ttlMs: number,
  factory: () => Promise<T>,
): Promise<T> {
  const now = Date.now()
  const hit = store.get(key)
  if (hit && hit.expiresAt > now) {
    return hit.value as T
  }
  const running = inFlight.get(key)
  if (running) return running as Promise<T>

  const startedGeneration = generation
  const promise: Promise<T> = factory()
    .then((value) => {
      if (startedGeneration === generation) {
        store.set(key, { value, expiresAt: now + ttlMs })
      }
      return value
    })
    .finally(() => {
      // Only remove our own entry: an invalidation may already have replaced it.
      if (inFlight.get(key) === promise) inFlight.delete(key)
    })
  inFlight.set(key, promise)
  return promise
}

export function invalidateCache(prefix?: string): void {
  generation += 1
  if (!prefix) {
    store.clear()
    inFlight.clear()
    return
  }
  for (const key of [...store.keys()]) {
    if (key.startsWith(prefix)) store.delete(key)
  }
  for (const key of [...inFlight.keys()]) {
    if (key.startsWith(prefix)) inFlight.delete(key)
  }
}
