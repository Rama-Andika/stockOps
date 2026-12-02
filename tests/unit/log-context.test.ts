import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it } from 'vitest'
import { currentRequestId, getLogContext, runWithLogContext } from '~/server/logging/log-context'

describe('log context', () => {
  it('has no context outside a run', () => {
    expect(getLogContext()).toBeUndefined()
    expect(currentRequestId()).toBeUndefined()
  })

  it('keeps the request id across awaits and timers inside a run', async () => {
    const seen = await runWithLogContext({ reqId: 'r-1' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return currentRequestId()
    })
    expect(seen).toBe('r-1')
    expect(currentRequestId()).toBeUndefined()
  })

  it('does not mix up two runs that overlap', async () => {
    const slow = runWithLogContext({ reqId: 'slow' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return currentRequestId()
    })
    const fast = runWithLogContext({ reqId: 'fast' }, async () => currentRequestId())
    expect(await fast).toBe('fast')
    expect(await slow).toBe('slow')
  })

  it('reads the storage that another program put on globalThis', () => {
    // scripts/serve.mjs publishes its AsyncLocalStorage under this registered symbol.
    const shared = (globalThis as unknown as Record<symbol, AsyncLocalStorage<{ reqId?: string }>>)[
      Symbol.for('stockops.logContext')
    ]
    expect(shared).toBeInstanceOf(AsyncLocalStorage)
    const seen = shared?.run({ reqId: 'from-serve' }, () => currentRequestId())
    expect(seen).toBe('from-serve')
  })
})
