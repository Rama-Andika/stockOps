import { describe, expect, it } from 'vitest'
// @ts-expect-error - ESM script without TypeScript declarations
import { createRequestId, REQUEST_ID_PATTERN } from '../../scripts/lib/request-id.mjs'

describe('createRequestId', () => {
  it('is the local time of the request followed by five random characters', () => {
    const id = createRequestId(new Date(2026, 10, 25, 10, 15, 30)) as string
    expect(id).toMatch(/^20261125-101530-[a-hjkmnp-z2-9]{5}$/)
    expect(id).toMatch(REQUEST_ID_PATTERN)
  })

  it('differs between two ids made in the same second', () => {
    const date = new Date(2026, 10, 25, 10, 15, 30)
    const ids = new Set(Array.from({ length: 50 }, () => createRequestId(date) as string))
    expect(ids.size).toBeGreaterThan(45)
  })

  it('never uses a look-alike character in the random part', () => {
    for (let i = 0; i < 200; i++) {
      const suffix = (createRequestId(new Date()) as string).slice(-5)
      expect(suffix).not.toMatch(/[ilo01]/)
    }
  })

  it('works without an argument', () => {
    expect(createRequestId() as string).toMatch(REQUEST_ID_PATTERN)
  })
})
