/**
 * Wall-clock time of the server process, in the zone given by its TZ variable. Log lines and file
 * names use the same clock, so a line written just after midnight lands in the new day's file.
 */

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** "2026-11-25", the calendar day of `date` in the zone of this process. */
export function logDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** "2026-11-25T10:15:30.123+08:00": local time with its offset ("+00:00" for UTC). */
export function formatLogTime(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const zone = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  return `${logDay(date)}T${clock}.${pad(date.getMilliseconds(), 3)}${zone}`
}
