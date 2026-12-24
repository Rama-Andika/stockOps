import { describe, expect, it } from 'vitest'
import {
  allocate,
  diffQuantities,
  sameQuantities,
  sumByItem,
  transferLineKey,
} from '~/core/transfer/quantities'
import {
  buildTransferMarker,
  hasReceiveMarker,
  isReturnNote,
  joinNote,
  toLatin1,
} from '~/core/transfer/note'

describe('qty penerimaan transfer', () => {
  it('menjumlahkan baris item yang sama dan membuang total nol', () => {
    const totals = sumByItem([
      { itemMasterId: 'A', qty: '2.00' },
      { itemMasterId: 'A', qty: 3 },
      { itemMasterId: 'B', qty: '0.000' },
    ])
    expect([...totals]).toEqual([['A', 5]])
  })

  it('membandingkan dua daftar qty tanpa peduli urutan', () => {
    const a = new Map([
      ['A', 5],
      ['B', 1],
    ])
    const b = new Map([
      ['B', 1],
      ['A', 5],
    ])
    expect(sameQuantities(a, b)).toBe(true)
    expect(sameQuantities(a, new Map([['A', 5]]))).toBe(false)
    expect(sameQuantities(a, new Map([...a, ['B', 2]]))).toBe(false)
  })

  it('menghitung kurang dan lebih per item yang dikirim', () => {
    const sent = new Map([
      ['A', 10],
      ['B', 10],
      ['C', 10],
    ])
    const scanned = new Map([
      ['A', 8],
      ['B', 12],
    ])
    expect(diffQuantities(sent, scanned)).toEqual([
      { itemMasterId: 'A', sent: 10, scanned: 8, received: 8, short: 2, excess: 0 },
      { itemMasterId: 'B', sent: 10, scanned: 12, received: 10, short: 0, excess: 2 },
      { itemMasterId: 'C', sent: 10, scanned: 0, received: 0, short: 10, excess: 0 },
    ])
  })

  it('membagi qty diterima ke baris secara berurutan', () => {
    expect(allocate([2, 3], 4)).toEqual([2, 2])
    expect(allocate([2, 3], 0)).toEqual([0, 0])
    expect(allocate([0.1, 0.2], 0.3)).toEqual([0.1, 0.2])
  })

  it('membuat kunci baris lokal', () => {
    expect(transferLineKey('10', '20')).toBe('10:20')
  })
})

describe('penanda transfer setelah ERP membuang ";"', () => {
  const session = { sessionId: 'sess-12345678', deviceId: 'd1', userId: '7' }

  it('penanda terima dan retur tetap dikenali', () => {
    const received = buildTransferMarker('RCV', session).replaceAll(';', '')
    const returned = buildTransferMarker('RET', session).replaceAll(';', '')

    expect(hasReceiveMarker(received, session.sessionId)).toBe(true)
    expect(hasReceiveMarker(received, 'sess-1234567')).toBe(false)
    expect(isReturnNote(returned)).toBe(true)
    expect(isReturnNote(received)).toBe(false)
  })
})

describe('penanda catatan transfer', () => {
  const session = { sessionId: 'sess-12345678', deviceId: 'd1', userId: '7' }

  it('mengenali sesinya sendiri setelah digabung dengan catatan pengirim', () => {
    const note = joinNote('titipan gudang', buildTransferMarker('RCV', session))
    expect(note).toBe('titipan gudang\nPDT|RCV;SESS=sess-12345678;DEV=d1;USR=7')
    expect(hasReceiveMarker(note, session.sessionId)).toBe(true)
    expect(hasReceiveMarker(note, 'sess-1234567')).toBe(false)
  })

  it('dokumen anak membawa nomor asal dan tidak dianggap sudah diterima', () => {
    const note = buildTransferMarker('RET', { ...session, refNumber: '10112260007' })
    expect(note).toContain(';REF=10112260007')
    expect(hasReceiveMarker(note, session.sessionId)).toBe(false)
  })

  it('mengganti karakter yang tidak muat di kolom latin1', () => {
    expect(toLatin1('rusak \u{1F4E6} 2\u00b0\nbaris')).toBe('rusak ? 2\u00b0\nbaris')
  })

  it('tanpa bagian berisi menghasilkan teks kosong', () => {
    expect(joinNote(null, '  ', undefined)).toBe('')
  })
})
