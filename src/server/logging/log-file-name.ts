/**
 * Names and days of the daily log files ("app.2026-11-25.1.log"). Pure and free of pino, so tests
 * and the pruning code can load it without starting a logger.
 */
export const LOG_FILE_BASE = 'app'

/** "app.2026-11-25.1.log": the day, then the rotation number. */
export const LOG_FILE_PATTERN = /^app\.(\d{4}-\d{2}-\d{2})\.(\d+)\.log$/

/** The first day that is still kept: `retentionDays` before `today`. Both are "YYYY-MM-DD". */
export function cutoffDay(today: string, retentionDays: number): string {
  const day = new Date(Date.parse(`${today}T00:00:00Z`) - retentionDays * 86_400_000)
  return day.toISOString().slice(0, 10)
}
