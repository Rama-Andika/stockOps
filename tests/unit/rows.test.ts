import { describe, expect, it } from 'vitest'
import { rowsOf, str } from '~/server/db/rows'

describe('str', () => {
  it('turns null and undefined into an empty text', () => {
    expect(str(null)).toBe('')
    expect(str(undefined)).toBe('')
  })

  it('turns anything else into its text, a bigint without losing a digit', () => {
    expect(str('abc')).toBe('abc')
    expect(str(0)).toBe('0')
    expect(str(12.5)).toBe('12.5')
    expect(str(false)).toBe('false')
    expect(str(1441151880758558720n)).toBe('1441151880758558720')
  })
})

describe('rowsOf', () => {
  it('accepts a row array, a [rows, fields] pair and an object with rows', () => {
    expect(rowsOf([{ a: 1 }])).toEqual([{ a: 1 }])
    expect(rowsOf([[{ a: 1 }], [{ name: 'a' }]])).toEqual([{ a: 1 }])
    expect(rowsOf({ rows: [{ a: 1 }] })).toEqual([{ a: 1 }])
  })

  it('answers an empty list for anything else', () => {
    expect(rowsOf(null)).toEqual([])
    expect(rowsOf('x')).toEqual([])
    expect(rowsOf({})).toEqual([])
  })
})
