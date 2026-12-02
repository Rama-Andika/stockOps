import { DrizzleQueryError } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { serializeError } from '~/server/logging/error-serializer'

/** Same shape as a mysql2 error: the message repeats a data value. */
function mysqlError(): Error {
  const error = new Error("Duplicate entry 'secret-value' for key 'PRIMARY'") as Error &
    Record<string, unknown>
  error.code = 'ER_DUP_ENTRY'
  error.errno = 1062
  error.sqlState = '23000'
  error.sqlMessage = "Duplicate entry 'secret-value' for key 'PRIMARY'"
  error.sql = "INSERT INTO t VALUES ('secret-value')"
  return error
}

describe('serializeError', () => {
  it('keeps the type and message of a plain error and only the "at ..." lines of its stack', () => {
    const out = serializeError(new TypeError('bad input'))
    expect(out.type).toBe('TypeError')
    expect(out.message).toBe('bad input')
    expect(out.stack).toBeDefined()
    expect(out.stack).not.toContain('bad input')
    expect(out.stack?.split('\n').every((line) => /^\s+at /.test(line))).toBe(true)
  })

  it('never writes the parameter values of a real Drizzle failed-query error', () => {
    const error = new DrizzleQueryError(
      'SELECT *\n  FROM sysuser WHERE login_id = ?',
      ['secret-value'],
      mysqlError(),
    )
    // The raw error does contain the value: this is the leak the serializer exists to stop.
    expect(error.message).toContain('secret-value')

    const out = serializeError(error)
    expect(JSON.stringify(out)).not.toContain('secret-value')
    expect(out.type).toBe('DrizzleQueryError')
    expect(out.message).toBe('Failed query')
    expect(out.sql).toBe('SELECT * FROM sysuser WHERE login_id = ?')
    expect(out.cause).toMatchObject({
      message: 'ER_DUP_ENTRY',
      code: 'ER_DUP_ENTRY',
      errno: 1062,
      sqlState: '23000',
    })
  })

  it('keeps only code, errno and sqlState of a database error', () => {
    const out = serializeError(mysqlError())
    expect(out.message).toBe('ER_DUP_ENTRY')
    expect(out.sql).toBeUndefined()
    expect(JSON.stringify(out)).not.toContain('secret-value')
  })

  it('keeps the message of a connection error, which has no data in it', () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:3310') as Error & { code: string }
    error.code = 'ECONNREFUSED'
    const out = serializeError(error)
    expect(out.message).toBe('connect ECONNREFUSED 127.0.0.1:3310')
    expect(out.code).toBe('ECONNREFUSED')
  })

  it('follows the cause chain but stops at a fixed depth', () => {
    let error: Error = new Error('level-0')
    for (let level = 1; level <= 8; level++) error = new Error(`level-${level}`, { cause: error })
    let depth = 0
    for (let node = serializeError(error).cause; node; node = node.cause) depth += 1
    expect(depth).toBe(4)
  })

  it('describes a value that is not an Error without throwing', () => {
    expect(serializeError('plain text')).toEqual({ type: 'NonError', message: 'plain text' })
    expect(serializeError(42).message).toBe('42')
    expect(serializeError({ a: 1 }).message).toBe('[object]')
    expect(serializeError(undefined).message).toBe('[undefined]')
  })

  it('truncates a very long message', () => {
    const out = serializeError(new Error('x'.repeat(5000)))
    expect(out.message.length).toBeLessThan(2100)
    expect(out.message.endsWith('…')).toBe(true)
  })
})
