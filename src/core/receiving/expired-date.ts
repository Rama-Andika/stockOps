/**
 * The expiry date of a received line: the typing mask, parsing, validation, and the rule the
 * server uses to decide what to write into `pos_receive_item.expired_date`.
 *
 * Pure on purpose (no React, no Dexie, no database): the device validates what the operator
 * types, and the server re-checks the shape of whatever arrives, with the same calendar rules.
 * Dates are plain 'YYYY-MM-DD' strings and are never turned into `Date` objects for comparison;
 * ISO strings of this shape sort the same way as the dates they stand for.
 */

/** How far ahead an expiry date may lie before it is taken for a typo in the year. */
export const EXPIRED_DATE_MAX_YEARS = 10

/** The server never writes a year below this: MySQL DATE is only guaranteed from year 1000. */
const MIN_SERVER_YEAR = 1000

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const TYPED_DATE = /^(\d{2})\/?(\d{2})\/?(\d{2}|\d{4})$/

const WRONG_FORMAT = 'Format tanggal salah. Isi dd/mm/yyyy, contoh 15/08/2027.'
const NOT_IN_CALENDAR = 'Tanggal tidak ada di kalender.'
const ALREADY_EXPIRED = 'Sudah lewat dari hari ini. Barang kedaluwarsa tidak bisa diterima.'
const TOO_FAR = `Lebih dari ${EXPIRED_DATE_MAX_YEARS} tahun dari sekarang. Periksa tahunnya.`

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function toIso(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

/** Date -> 'YYYY-MM-DD' in the LOCAL time of the device: the calendar day the operator is in. */
export function toLocalDateIso(date: Date): string {
  return toIso(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** True only for a real calendar day written exactly as 'YYYY-MM-DD'. */
function isRealIsoDate(text: string): boolean {
  const match = ISO_DATE.exec(text)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
}

/**
 * The last day an expiry date may have: the same day and month as `today`,
 * `EXPIRED_DATE_MAX_YEARS` later. Also what the date picker uses as its `max`.
 */
export function latestExpiredDateIso(today: string): string {
  const [yearText, monthText, dayText] = today.split('-')
  const year = Number(yearText) + EXPIRED_DATE_MAX_YEARS
  const month = Number(monthText)
  const day = Number(dayText)
  // 29 February has no twin when the target year is not a leap year.
  const safeDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day
  return toIso(year, month, safeDay)
}

/**
 * Keeps digits and slashes and shows them as dd/mm/yyyy, adding the slashes by itself.
 * A part that was emptied stays empty: if the digits after it slid over to fill it, the day or
 * month could never be deleted and retyped (and the cursor would jump to the end).
 * No slash is ever left dangling at the end, so Backspace always removes a digit.
 */
export function maskExpiredDateInput(raw: string): string {
  const [day = '', month = '', ...rest] = raw.replace(/[^\d/]/g, '').split('/')
  // Digits that do not fit in a part spill into the next one; that is what types the slashes.
  const monthDigits = day.slice(2) + month
  const yearDigits = monthDigits.slice(2) + rest.join('')
  const parts = [day.slice(0, 2), monthDigits.slice(0, 2), yearDigits.slice(0, 4)]
  while (parts.length > 0 && !parts[parts.length - 1]) parts.pop()
  return parts.join('/')
}

/** 'YYYY-MM-DD' -> 'dd/mm/yyyy'; anything else (null, undefined, bad text) -> ''. */
export function formatExpiredDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const match = ISO_DATE.exec(iso)
  return match ? `${match[3]}/${match[2]}/${match[1]}` : ''
}

export type ExpiredDateCheck = { ok: true; value: string | null } | { ok: false; message: string }

/**
 * Checks a day that is already in ISO form (this is what the browser's date picker gives).
 * Rejects days before `today` and days further than EXPIRED_DATE_MAX_YEARS ahead. `today` itself
 * is allowed: the goods are still good through the end of the printed day.
 */
export function checkExpiredDateIso(iso: string, today: string): ExpiredDateCheck {
  if (!isRealIsoDate(iso)) return { ok: false, message: NOT_IN_CALENDAR }
  if (iso < today) return { ok: false, message: ALREADY_EXPIRED }
  if (iso > latestExpiredDateIso(today)) return { ok: false, message: TOO_FAR }
  return { ok: true, value: iso }
}

/**
 * Checks what the operator typed. Empty text is fine and means "no expiry date" (`value: null`).
 * Six digits are read as dd/mm/yy (year 20yy); eight digits as dd/mm/yyyy; anything else is a
 * wrong format. The slashes may be left out, but must not sit anywhere else: a half-edited
 * "12/1/027" also has six digits and would otherwise be saved as 12/10/27.
 */
export function checkExpiredDateText(text: string, today: string): ExpiredDateCheck {
  if (!/\d/.test(text)) return { ok: true, value: null }
  const match = TYPED_DATE.exec(text)
  if (!match) return { ok: false, message: WRONG_FORMAT }
  const day = Number(match[1])
  const month = Number(match[2])
  const year = match[3]!.length === 2 ? 2000 + Number(match[3]) : Number(match[3])
  return checkExpiredDateIso(toIso(year, month, day), today)
}

export interface ExpiredDateWrite {
  /** What goes into the column: a date, or NULL for "no expiry date". */
  value: string | null
  /** True when the device sent something that is not a usable date (it was turned into NULL). */
  invalid: boolean
}

/**
 * What the server writes into `pos_receive_item.expired_date` for one received line.
 *
 * - `undefined` (the field is absent): the device is an older app version that does not know the
 *   field. It keeps getting the receive day, exactly as before this field existed.
 * - `null`: a new device, and the operator left the field empty on purpose: write NULL.
 * - a real 'YYYY-MM-DD' day: written as it is. The server checks the shape only; whether the day
 *   is in the past is the device's business, because a wrong device clock must not be able to
 *   make a whole session fail.
 * - anything else: NULL, with `invalid: true` so the caller can log it. Never an error: one bad
 *   date must not reject the whole session.
 *
 * Keep `undefined` and `null` apart everywhere on the way here; if they ever collapse into one,
 * every empty field of a new device silently becomes the receive day again.
 */
export function resolveExpiredDateForWrite(
  input: string | null | undefined,
  receiveDay: string,
): ExpiredDateWrite {
  if (input === undefined) return { value: receiveDay, invalid: false }
  if (input === null) return { value: null, invalid: false }
  const match = ISO_DATE.exec(input)
  if (match && Number(match[1]) >= MIN_SERVER_YEAR && isRealIsoDate(input)) {
    return { value: input, invalid: false }
  }
  return { value: null, invalid: true }
}
