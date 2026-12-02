import { describe, expect, it } from 'vitest'
import { classifyError } from '~/server/logging/classify-error'

function withCode(code: string, errno?: number): Error {
  const error = new Error('x') as Error & { code: string; errno?: number }
  error.code = code
  if (errno !== undefined) error.errno = errno
  return error
}

describe('classifyError', () => {
  it('calls a refused or lost connection DB_UNAVAILABLE', () => {
    expect(classifyError(withCode('ECONNREFUSED'))).toBe('DB_UNAVAILABLE')
    expect(classifyError(withCode('PROTOCOL_CONNECTION_LOST'))).toBe('DB_UNAVAILABLE')
    expect(classifyError(withCode('ER_ACCESS_DENIED_ERROR'))).toBe('DB_UNAVAILABLE')
  })

  it('calls a stopped query TIMEOUT, by code or by errno', () => {
    expect(classifyError(withCode('ER_QUERY_TIMEOUT'))).toBe('TIMEOUT')
    expect(classifyError(withCode('SOMETHING', 3024))).toBe('TIMEOUT')
    expect(classifyError(withCode('SOMETHING', 1969))).toBe('TIMEOUT')
  })

  it('finds the code on the cause, because Drizzle wraps the driver error', () => {
    const wrapped = new Error('Failed query', { cause: withCode('ECONNRESET') })
    expect(classifyError(wrapped)).toBe('DB_UNAVAILABLE')
  })

  it('answers INTERNAL_ERROR for everything else', () => {
    expect(classifyError(new Error('bug'))).toBe('INTERNAL_ERROR')
    expect(classifyError(withCode('ER_DUP_ENTRY', 1062))).toBe('INTERNAL_ERROR')
    expect(classifyError('text')).toBe('INTERNAL_ERROR')
    expect(classifyError(undefined)).toBe('INTERNAL_ERROR')
  })

  it('stops following a cause chain that loops', () => {
    const a = new Error('a') as Error & { cause?: unknown }
    const b = new Error('b') as Error & { cause?: unknown }
    a.cause = b
    b.cause = a
    expect(classifyError(a)).toBe('INTERNAL_ERROR')
  })
})
