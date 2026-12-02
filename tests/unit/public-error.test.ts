import { describe, expect, it } from 'vitest'
import { runWithLogContext } from '~/server/logging/log-context'
import { withReference } from '~/server/logging/public-error'

describe('withReference', () => {
  it('adds the category and the request id of the running request', () => {
    const text = runWithLogContext({ reqId: '20261125-101530-k7q2m' }, () =>
      withReference('Server gagal.', new Error('bug')),
    )
    expect(text).toBe('Server gagal. (Kode: INTERNAL_ERROR#20261125-101530-k7q2m)')
  })

  it('adds only the category outside a request', () => {
    const error = Object.assign(new Error('x'), { code: 'ECONNREFUSED' })
    expect(withReference('Server gagal.', error)).toBe('Server gagal. (Kode: DB_UNAVAILABLE)')
  })

  it('never puts the raw error text in the message', () => {
    const text = withReference('Server gagal.', new Error('password=hunter2'))
    expect(text).not.toContain('hunter2')
  })
})
