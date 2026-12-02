import { AsyncLocalStorage } from 'node:async_hooks'

/** What every log line written while a request runs carries along. */
export type LogContext = {
  reqId?: string
}

/**
 * The storage lives on `globalThis` under a registered symbol because two separate programs must
 * share ONE instance: scripts/serve.mjs (plain Node, outside the bundle) opens the context around
 * each request, and the bundled server code reads it. Two `new AsyncLocalStorage()` would never
 * see each other's store.
 */
const STORAGE_KEY = Symbol.for('stockops.logContext')

type StorageHolder = { [STORAGE_KEY]?: AsyncLocalStorage<LogContext> }

function storage(): AsyncLocalStorage<LogContext> {
  const holder = globalThis as unknown as StorageHolder
  const existing = holder[STORAGE_KEY]
  if (existing) return existing
  const created = new AsyncLocalStorage<LogContext>()
  holder[STORAGE_KEY] = created
  return created
}

/** Runs `work` with `context`. Anything it starts (promises, timers) keeps seeing that context. */
export function runWithLogContext<T>(context: LogContext, work: () => T): T {
  return storage().run(context, work)
}

export function getLogContext(): LogContext | undefined {
  return storage().getStore()
}

/** The id of the request being handled; undefined outside a request (dev server, tests). */
export function currentRequestId(): string | undefined {
  return getLogContext()?.reqId
}
