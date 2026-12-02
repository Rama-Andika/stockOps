import { describe, expect, it, vi } from 'vitest'
import { CLIENT_ERROR_LIMITS } from '~/core/contracts/schemas'
import {
  createClientErrorReporter,
  MAX_REPORTS_PER_PAGE,
  toReport,
} from '~/features/diagnostics/client-error-reporter'

describe('toReport', () => {
  it('copies name, message, route and stack of an Error', () => {
    const report = toReport(new TypeError('bad'), 'error', '/receiving', 'UA')
    expect(report).toMatchObject({
      origin: 'error',
      name: 'TypeError',
      message: 'bad',
      route: '/receiving',
      userAgent: 'UA',
    })
    expect(report.stack).toContain('TypeError')
  })

  it('describes a value that is not an Error', () => {
    expect(toReport('oops', 'unhandledrejection', '/')).toMatchObject({
      name: 'NonError',
      message: 'oops',
    })
  })

  it('cuts every text to its limit, so the server never rejects a report for its size', () => {
    const long = 'x'.repeat(5000)
    const error = Object.assign(new Error(long), { name: long, stack: long })
    const report = toReport(error, 'error', long, long)
    expect(report.name).toHaveLength(CLIENT_ERROR_LIMITS.name)
    expect(report.message).toHaveLength(CLIENT_ERROR_LIMITS.message)
    expect(report.route).toHaveLength(CLIENT_ERROR_LIMITS.route)
    expect(report.stack).toHaveLength(CLIENT_ERROR_LIMITS.stack)
    expect(report.userAgent).toHaveLength(CLIENT_ERROR_LIMITS.userAgent)
  })

  it('leaves out the stack and the user agent when there are none', () => {
    const report = toReport('text', 'error', '/')
    expect(report).not.toHaveProperty('stack')
    expect(report).not.toHaveProperty('userAgent')
  })
})

describe('createClientErrorReporter', () => {
  it('sends an error once per page load, however often it repeats', () => {
    const send = vi.fn(async () => undefined)
    const reporter = createClientErrorReporter(send)
    for (let i = 0; i < 5; i++) reporter.report(new Error('same'), 'error', '/a')
    reporter.report(new Error('same'), 'error', '/b')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('stops after the limit of reports per page load', () => {
    const send = vi.fn(async () => undefined)
    const reporter = createClientErrorReporter(send)
    for (let i = 0; i < 50; i++) reporter.report(new Error(`e${i}`), 'error', '/')
    expect(send).toHaveBeenCalledTimes(MAX_REPORTS_PER_PAGE)
  })

  it('never throws or rejects when sending fails, so a report cannot start an error loop', async () => {
    const send = vi.fn(async () => {
      throw new Error('offline')
    })
    const reporter = createClientErrorReporter(send)
    expect(() => reporter.report(new Error('x'), 'error', '/')).not.toThrow()
    await Promise.resolve()
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not throw when the sender throws synchronously', () => {
    const send = vi.fn(() => {
      throw new Error('sync boom')
    }) as unknown as () => Promise<void>
    const reporter = createClientErrorReporter(send)
    expect(() => reporter.report(new Error('x'), 'error', '/')).not.toThrow()
  })
})
