/**
 * A first-come-first-served gate: at most `limit` jobs run at the same moment and the rest wait
 * their turn in the order they arrived.
 *
 * It exists because one receiving session pins several database connections at once (see
 * CONNECTIONS_PER_SESSION in src/server/services/sync-service.ts), and the pool is small. Without
 * a gate, enough simultaneous pushes make every connection belong to a session that is still
 * waiting for one more, and nothing moves until a lock times out.
 *
 * The gate lives in ONE process. Each process has its own pool, so each needs its own gate.
 */
export type Limiter = {
  /**
   * Runs `job` when a slot is free. `waitedMs` is how long the job stood in line before it
   * started. A job that throws still frees its slot, and its error reaches the caller.
   */
  run<T>(job: () => Promise<T>): Promise<{ value: T; waitedMs: number }>
}

export function createLimiter(limit: number, now: () => number = Date.now): Limiter {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`limit harus berupa integer >= 1 (diterima: ${limit})`)
  }

  let active = 0
  const waiting: Array<() => void> = []

  function acquire(): Promise<void> {
    if (active < limit) {
      active += 1
      return Promise.resolve()
    }
    // The slot is handed over by release(), which leaves `active` unchanged.
    return new Promise<void>((resolve) => waiting.push(resolve))
  }

  function release(): void {
    const next = waiting.shift()
    if (next) next()
    else active -= 1
  }

  return {
    async run(job) {
      const queuedAt = now()
      await acquire()
      const waitedMs = now() - queuedAt
      try {
        return { value: await job(), waitedMs }
      } finally {
        release()
      }
    },
  }
}
