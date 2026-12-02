import { describe, expect, it } from 'vitest'
import { normalizeLocationIds, sameLocationIds } from '~/core/access/location-ids'

describe('location-ids', () => {
  it('menyaring duplikat dan mengurutkan secara numerik sebagai teks', () => {
    expect(normalizeLocationIds(['6660031', '5044048676177565078', '6660031'])).toEqual([
      '6660031',
      '5044048676177565078',
    ])
  })

  it('membuang nol, string kosong, teks bukan angka, dan nol di depan', () => {
    expect(normalizeLocationIds(['0', '', 'abc', '007', '12'])).toEqual(['12'])
  })

  it('mengembalikan array kosong untuk masukan kosong', () => {
    expect(normalizeLocationIds([])).toEqual([])
  })

  it('sameLocationIds bernilai true walau urutan atau duplikatnya berbeda', () => {
    expect(sameLocationIds(['2', '10'], ['10', '2', '2'])).toBe(true)
  })

  it('sameLocationIds bernilai false bila isinya berbeda', () => {
    expect(sameLocationIds(['1'], ['1', '2'])).toBe(false)
  })

  it('menjaga presisi ID yang lebih besar dari 2^53', () => {
    expect(normalizeLocationIds(['5044048676177565078'])).toEqual(['5044048676177565078'])
  })
})
