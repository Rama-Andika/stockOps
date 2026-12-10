import { describe, expect, it } from 'vitest'
import {
  checkExpiredDateIso,
  checkExpiredDateText,
  formatExpiredDate,
  latestExpiredDateIso,
  maskExpiredDateInput,
  resolveExpiredDateForWrite,
  toLocalDateIso,
} from '~/core/receiving/expired-date'

// Fixed "today" so no test depends on the real clock.
const TODAY = '2026-12-09'

describe('maskExpiredDateInput', () => {
  it('menyisipkan garis miring dan tidak meninggalkannya menggantung', () => {
    expect(maskExpiredDateInput('')).toBe('')
    expect(maskExpiredDateInput('1')).toBe('1')
    expect(maskExpiredDateInput('15')).toBe('15')
    expect(maskExpiredDateInput('150')).toBe('15/0')
    expect(maskExpiredDateInput('1508')).toBe('15/08')
    expect(maskExpiredDateInput('15082')).toBe('15/08/2')
    expect(maskExpiredDateInput('15082027')).toBe('15/08/2027')
  })

  it('membuang karakter bukan angka dan memotong di 8 angka', () => {
    expect(maskExpiredDateInput('ab15-08-2027')).toBe('15/08/2027')
    expect(maskExpiredDateInput('150820279999')).toBe('15/08/2027')
    expect(maskExpiredDateInput('15/')).toBe('15')
  })

  it('hari atau bulan yang dihapus tetap kosong, angka sesudahnya tidak bergeser', () => {
    expect(maskExpiredDateInput('/08/2027')).toBe('/08/2027')
    expect(maskExpiredDateInput('1/08/2027')).toBe('1/08/2027')
    expect(maskExpiredDateInput('15//2027')).toBe('15//2027')
    expect(maskExpiredDateInput('15/8/2027')).toBe('15/8/2027')
    expect(maskExpiredDateInput('//2027')).toBe('//2027')
    expect(maskExpiredDateInput('//')).toBe('')
  })
})

describe('formatExpiredDate', () => {
  it('mengubah ISO menjadi dd/mm/yyyy', () => {
    expect(formatExpiredDate('2027-08-15')).toBe('15/08/2027')
  })

  it('mengembalikan teks kosong untuk null, undefined, atau teks rusak', () => {
    expect(formatExpiredDate(null)).toBe('')
    expect(formatExpiredDate(undefined)).toBe('')
    expect(formatExpiredDate('abc')).toBe('')
    expect(formatExpiredDate('2027-8-15')).toBe('')
  })
})

describe('checkExpiredDateText', () => {
  it('kosong berarti tanpa tanggal (null) dan sah', () => {
    expect(checkExpiredDateText('', TODAY)).toEqual({ ok: true, value: null })
    expect(checkExpiredDateText('   ', TODAY)).toEqual({ ok: true, value: null })
  })

  it('membaca 8 angka sebagai dd/mm/yyyy', () => {
    expect(checkExpiredDateText('15/08/2027', TODAY)).toEqual({ ok: true, value: '2027-08-15' })
    expect(checkExpiredDateText('15082027', TODAY)).toEqual({ ok: true, value: '2027-08-15' })
  })

  it('membaca 6 angka sebagai dd/mm/yy dengan tahun 20yy', () => {
    expect(checkExpiredDateText('150827', TODAY)).toEqual({ ok: true, value: '2027-08-15' })
  })

  it('jumlah angka selain 6 atau 8 adalah format salah', () => {
    for (const text of ['1', '1508', '15/08/2', '15/08/202', '1508202799']) {
      const result = checkExpiredDateText(text, TODAY)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.message).toContain('Format tanggal salah')
    }
  })

  it('garis miring di tempat yang salah tidak dibaca sebagai tanggal lain', () => {
    // Six digits each, left over from editing: none of them may be saved.
    for (const text of ['12/1/027', '1/12/027', '/12/2027', '12//2027']) {
      expect(checkExpiredDateText(text, TODAY).ok).toBe(false)
    }
  })

  it('menolak hari yang tidak ada di kalender', () => {
    for (const text of ['31022027', '29022027', '00082027', '15132027', '32012027']) {
      const result = checkExpiredDateText(text, TODAY)
      expect(result).toEqual({ ok: false, message: 'Tanggal tidak ada di kalender.' })
    }
  })

  it('menerima 29 Februari di tahun kabisat', () => {
    expect(checkExpiredDateText('29022028', TODAY)).toEqual({ ok: true, value: '2028-02-29' })
  })

  it('hari ini boleh, kemarin ditolak', () => {
    expect(checkExpiredDateText('09122026', TODAY)).toEqual({ ok: true, value: '2026-12-09' })
    const result = checkExpiredDateText('08122026', TODAY)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('Sudah lewat')
  })

  it('batas atas persis 10 tahun boleh, sehari lebih ditolak', () => {
    expect(checkExpiredDateText('09122036', TODAY)).toEqual({ ok: true, value: '2036-12-09' })
    const result = checkExpiredDateText('10122036', TODAY)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('Lebih dari 10 tahun')
  })

  it('tahun salah ketik jauh di depan ditolak', () => {
    expect(checkExpiredDateText('15082999', TODAY).ok).toBe(false)
  })

  it('hari ini 29 Februari: batas atas jatuh di 28 Februari tahun non-kabisat', () => {
    expect(checkExpiredDateText('28022038', '2028-02-29')).toEqual({
      ok: true,
      value: '2038-02-28',
    })
    expect(checkExpiredDateText('01032038', '2028-02-29').ok).toBe(false)
  })
})

describe('checkExpiredDateIso', () => {
  it('menerima hari ISO yang sah dan dalam rentang', () => {
    expect(checkExpiredDateIso('2027-08-15', TODAY)).toEqual({ ok: true, value: '2027-08-15' })
  })

  it('menolak hari yang lewat, terlalu jauh, atau bentuknya bukan ISO penuh', () => {
    expect(checkExpiredDateIso('2026-12-08', TODAY).ok).toBe(false)
    expect(checkExpiredDateIso('2036-12-10', TODAY).ok).toBe(false)
    expect(checkExpiredDateIso('2027-8-15', TODAY)).toEqual({
      ok: false,
      message: 'Tanggal tidak ada di kalender.',
    })
  })
})

describe('latestExpiredDateIso', () => {
  it('menambah 10 tahun dengan hari dan bulan yang sama', () => {
    expect(latestExpiredDateIso('2026-12-09')).toBe('2036-12-09')
  })

  it('29 Februari jatuh ke 28 Februari bila tahun tujuan bukan kabisat', () => {
    expect(latestExpiredDateIso('2028-02-29')).toBe('2038-02-28')
    expect(latestExpiredDateIso('2024-02-29')).toBe('2034-02-28')
  })
})

describe('toLocalDateIso', () => {
  it('memakai hari kalender lokal, bukan UTC', () => {
    expect(toLocalDateIso(new Date(2026, 11, 9, 23, 59))).toBe('2026-12-09')
    expect(toLocalDateIso(new Date(2026, 0, 5, 0, 1))).toBe('2026-01-05')
  })
})

describe('resolveExpiredDateForWrite', () => {
  const RECEIVE_DAY = '2025-10-25'

  it('field tidak ada (aplikasi lama) -> tanggal terima, seperti sebelum fitur ini', () => {
    expect(resolveExpiredDateForWrite(undefined, RECEIVE_DAY)).toEqual({
      value: RECEIVE_DAY,
      invalid: false,
    })
  })

  it('null eksplisit (perangkat baru, sengaja dikosongkan) -> NULL', () => {
    expect(resolveExpiredDateForWrite(null, RECEIVE_DAY)).toEqual({ value: null, invalid: false })
  })

  it('tanggal ISO yang sah ditulis apa adanya, termasuk yang sudah lewat', () => {
    expect(resolveExpiredDateForWrite('2027-08-15', RECEIVE_DAY)).toEqual({
      value: '2027-08-15',
      invalid: false,
    })
    expect(resolveExpiredDateForWrite('2020-01-01', RECEIVE_DAY)).toEqual({
      value: '2020-01-01',
      invalid: false,
    })
  })

  it('selain itu menjadi NULL dan ditandai invalid, tidak pernah melempar galat', () => {
    for (const bad of ['', 'abc', '2027-02-31', '2027-8-15', '15/08/2027', '0027-08-15']) {
      expect(resolveExpiredDateForWrite(bad, RECEIVE_DAY)).toEqual({ value: null, invalid: true })
    }
  })
})
