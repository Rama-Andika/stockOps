import { describe, expect, it } from 'vitest'
import type { Database } from '~/server/db/client'
import { runWithLogContext } from '~/server/logging/log-context'
import { loginOnline } from '~/server/services/auth-service'

/** A database whose every query fails the way a refused connection does. */
function unreachableDb(): Database {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3310'), {
    code: 'ECONNREFUSED',
  })
  return {
    select: () => {
      throw refused
    },
  } as unknown as Database
}

describe('loginOnline: reference on a server failure', () => {
  it('answers SERVER_ERROR with a reference made of the category and the request id', async () => {
    const result = await runWithLogContext({ reqId: '20261125-101530-k7q2m' }, () =>
      loginOnline({ loginId: 'x', password: 'y', deviceId: 'd' }, unreachableDb()),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('SERVER_ERROR')
    expect(result.message).toContain('Server sedang bermasalah.')
    expect(result.message).toContain('(Kode: DB_UNAVAILABLE#20261125-101530-k7q2m)')
  })

  it('never puts the raw error text in the answer', async () => {
    const result = await loginOnline(
      { loginId: 'x', password: 'y', deviceId: 'd' },
      unreachableDb(),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).not.toContain('127.0.0.1')
    expect(result.message).not.toContain('ECONNREFUSED')
  })
})
