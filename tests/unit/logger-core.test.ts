import { DrizzleQueryError } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWithLogContext } from '~/server/logging/log-context'
import {
  captureLogs,
  createLogger,
  resetLoggerForTests,
  resolveLogLevel,
} from '~/server/logging/logger-core'

afterEach(() => {
  vi.unstubAllEnvs()
  resetLoggerForTests()
})

describe('resolveLogLevel', () => {
  it('uses a known level, otherwise info', () => {
    expect(resolveLogLevel('debug', false)).toBe('debug')
    expect(resolveLogLevel('WARN', false)).toBe('info')
    expect(resolveLogLevel(undefined, false)).toBe('info')
    expect(resolveLogLevel('nonsense', false)).toBe('info')
  })

  it('is silent under a test unless LOG_LEVEL names a level', () => {
    expect(resolveLogLevel(undefined, true)).toBe('silent')
    expect(resolveLogLevel('nonsense', true)).toBe('silent')
    expect(resolveLogLevel('debug', true)).toBe('debug')
  })
})

describe('createLogger', () => {
  it('writes one JSON object with level, time, scope, fields and message', () => {
    const capture = captureLogs()
    createLogger('sync').info({ sessions: 3, synced: 2 }, 'push selesai')
    const [entry] = capture.entries()
    capture.stop()
    expect(entry).toMatchObject({
      level: 'info',
      scope: 'sync',
      msg: 'push selesai',
      sessions: 3,
      synced: 2,
    })
    expect(String(entry?.time)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/,
    )
  })

  it('has no scope without one', () => {
    const capture = captureLogs()
    createLogger().info({}, 'x')
    const [entry] = capture.entries()
    capture.stop()
    expect(entry).not.toHaveProperty('scope')
  })

  it('adds the environment from APP_ENV and leaves it out when there is none', () => {
    vi.stubEnv('APP_ENV', 'staging')
    const withEnv = captureLogs()
    createLogger('x').info({}, 'hello')
    expect(withEnv.entries()[0]?.env).toBe('staging')
    withEnv.stop()
    resetLoggerForTests()

    vi.stubEnv('APP_ENV', '')
    const without = captureLogs()
    createLogger('x').info({}, 'hello')
    expect(without.entries()[0]).not.toHaveProperty('env')
    without.stop()
  })

  it('adds the request id of the running request to every line', async () => {
    const capture = captureLogs()
    await runWithLogContext({ reqId: '20261125-101530-k7q2m' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      createLogger('sync').warn({}, 'inside')
    })
    createLogger('sync').warn({}, 'outside')
    const [inside, outside] = capture.entries()
    capture.stop()
    expect(inside?.reqId).toBe('20261125-101530-k7q2m')
    expect(outside).not.toHaveProperty('reqId')
  })

  it('writes an error under "err" without the parameter values of a failed query', () => {
    const capture = captureLogs()
    const error = new DrizzleQueryError('SELECT ?', ['secret-value'], new Error('boom'))
    createLogger('sync').error({ err: error }, 'push gagal')
    const text = capture.lines().join('')
    const [entry] = capture.entries()
    capture.stop()
    expect(text).not.toContain('secret-value')
    expect(entry?.err).toMatchObject({ type: 'DrizzleQueryError', message: 'Failed query' })
  })

  it('drops lines below the level', () => {
    vi.stubEnv('LOG_LEVEL', 'warn')
    resetLoggerForTests()
    const capture = captureLogs('warn')
    createLogger('x').info({}, 'quiet')
    createLogger('x').error({}, 'loud')
    const entries = capture.entries()
    capture.stop()
    expect(entries.map((entry) => entry.msg)).toEqual(['loud'])
  })
})
