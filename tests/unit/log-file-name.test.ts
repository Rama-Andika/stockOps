import { describe, expect, it } from 'vitest'
import { cutoffDay, LOG_FILE_PATTERN } from '~/server/logging/log-file-name'

describe('LOG_FILE_PATTERN', () => {
  it('matches only the files this app writes', () => {
    expect(LOG_FILE_PATTERN.exec('app.2026-11-25.1.log')?.[1]).toBe('2026-11-25')
    expect(LOG_FILE_PATTERN.test('app.2026-11-25.12.log')).toBe(true)
    expect(LOG_FILE_PATTERN.test('app.log')).toBe(false)
    expect(LOG_FILE_PATTERN.test('app.2026-11-25.log')).toBe(false)
    expect(LOG_FILE_PATTERN.test('other.2026-11-25.1.log')).toBe(false)
    expect(LOG_FILE_PATTERN.test('app.2026-11-25.1.log.gz')).toBe(false)
  })
})

describe('cutoffDay', () => {
  it('goes back by the retention, across a month and a year', () => {
    expect(cutoffDay('2026-11-25', 30)).toBe('2026-10-26')
    expect(cutoffDay('2026-01-10', 30)).toBe('2025-12-11')
    expect(cutoffDay('2026-03-01', 1)).toBe('2026-02-28')
  })
})
