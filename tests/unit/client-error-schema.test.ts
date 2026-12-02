import { describe, expect, it } from 'vitest'
import { CLIENT_ERROR_LIMITS, clientErrorInputSchema } from '~/core/contracts/schemas'

const valid = {
  origin: 'error' as const,
  name: 'TypeError',
  message: 'x is not a function',
  route: '/receiving',
}

describe('clientErrorInputSchema', () => {
  it('accepts a report and defaults the credentials to an empty list', () => {
    const parsed = clientErrorInputSchema.parse(valid)
    expect(parsed.credentials).toEqual([])
    expect(parsed.stack).toBeUndefined()
  })

  it('accepts texts exactly at their limits', () => {
    const parsed = clientErrorInputSchema.parse({
      ...valid,
      name: 'n'.repeat(CLIENT_ERROR_LIMITS.name),
      message: 'm'.repeat(CLIENT_ERROR_LIMITS.message),
      route: 'r'.repeat(CLIENT_ERROR_LIMITS.route),
      stack: 's'.repeat(CLIENT_ERROR_LIMITS.stack),
      userAgent: 'u'.repeat(CLIENT_ERROR_LIMITS.userAgent),
    })
    expect(parsed.stack).toHaveLength(CLIENT_ERROR_LIMITS.stack)
  })

  it('refuses a text one character over its limit', () => {
    expect(() =>
      clientErrorInputSchema.parse({
        ...valid,
        message: 'm'.repeat(CLIENT_ERROR_LIMITS.message + 1),
      }),
    ).toThrow()
    expect(() =>
      clientErrorInputSchema.parse({ ...valid, stack: 's'.repeat(CLIENT_ERROR_LIMITS.stack + 1) }),
    ).toThrow()
  })

  it('refuses an origin other than the two the browser listens for', () => {
    expect(() => clientErrorInputSchema.parse({ ...valid, origin: 'console' })).toThrow()
  })

  it('refuses a report without a message or a route', () => {
    expect(() => clientErrorInputSchema.parse({ ...valid, message: undefined })).toThrow()
    expect(() => clientErrorInputSchema.parse({ ...valid, route: undefined })).toThrow()
  })
})
