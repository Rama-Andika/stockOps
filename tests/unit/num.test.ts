import { describe, expect, it } from 'vitest'
import { dec2, gtDec2, sumDec2 } from '~/core/money/num'

describe('num', () => {
  it('dec2 membulatkan ke 2 desimal', () => {
    expect(dec2(1.005)).toBe(1.01)
    expect(dec2(2.344)).toBe(2.34)
    expect(dec2(0.1 + 0.2)).toBe(0.3)
  })

  it('sumDec2 jumlah stabil', () => {
    expect(sumDec2([0.1, 0.2])).toBe(0.3)
    expect(sumDec2([])).toBe(0)
  })

  it('perbandingan toleran galat floating point', () => {
    expect(gtDec2(10.0000000001, 10)).toBe(false)
    expect(gtDec2(10.01, 10)).toBe(true)
  })
})
