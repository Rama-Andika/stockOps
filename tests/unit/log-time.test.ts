import { describe, expect, it } from 'vitest'
import { formatLogTime, logDay } from '~/server/logging/log-time'

describe('formatLogTime', () => {
  it('writes local time with milliseconds and an offset', () => {
    const date = new Date(2026, 10, 25, 10, 15, 30, 7)
    expect(formatLogTime(date)).toMatch(/^2026-11-25T10:15:30\.007[+-]\d{2}:\d{2}$/)
  })

  it('writes the offset of the process zone', () => {
    const date = new Date(2026, 10, 25, 10, 15, 30, 7)
    const minutes = -date.getTimezoneOffset()
    const sign = minutes >= 0 ? '+' : '-'
    const hh = String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')
    const mm = String(Math.abs(minutes) % 60).padStart(2, '0')
    expect(formatLogTime(date).endsWith(`${sign}${hh}:${mm}`)).toBe(true)
  })
})

describe('logDay', () => {
  it('is the local calendar day', () => {
    expect(logDay(new Date(2026, 0, 5, 23, 59, 59))).toBe('2026-01-05')
    expect(logDay(new Date(2026, 11, 31, 0, 0, 0))).toBe('2026-12-31')
  })
})
