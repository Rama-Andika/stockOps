import type { LocalSyncLogEntry, StockOpsDb } from '~/data/local-db'
import {
  DIAG_LOG_MAX,
  DIAG_MESSAGE_MAX,
  DIAG_PROBLEM_LEVELS,
  DIAG_PRUNE_EVERY,
  type DiagEntryInput,
} from '~/core/contracts/diag-events'

/**
 * The diagnostics trail: a ring buffer in the `syncLog` table. It touches no other table and never
 * takes part in a transaction with one, which is why it can live apart from LocalRepository (whose
 * other methods are deliberately kept together because they share transactions). LocalRepository
 * keeps thin methods with the same names, so no caller changes.
 */

/**
 * Writes since the ring buffer was last trimmed. Module level, not per instance: the trim must
 * happen at most once per DIAG_PRUNE_EVERY writes across the whole app, and more than one
 * `LocalRepository` can exist (the sync tests build their own). The trim itself always runs on
 * the database of whichever instance is writing, so sharing the counter is harmless — but it
 * does make pruning non-deterministic in tests, which is why the tests call `pruneSyncLog()`
 * directly instead of writing a hundred entries.
 */
let logWritesSincePrune = 0

/**
 * The ONE way an entry enters the diagnostics trail.
 *
 * Everything funnels through here so that truncation and the ring buffer cannot be bypassed by
 * a new call site. It must never throw at its callers: writing the trail is diagnostics, and a
 * failed write may not change the outcome of a receiving session — `safeLog` in the sync engine
 * and `recordDiag` in the trail module both swallow, and `syncOutbox` relies on it.
 */
export async function writeLogEntry(db: StockOpsDb, entry: DiagEntryInput): Promise<void> {
  logWritesSincePrune += 1
  await db.syncLog.add({
    at: new Date().toISOString(),
    level: entry.level,
    message: entry.message.slice(0, DIAG_MESSAGE_MAX),
    sessionId: entry.sessionId,
    category: entry.category,
    event: entry.event,
    detail: entry.detail,
  })
  if (logWritesSincePrune < DIAG_PRUNE_EVERY) return
  logWritesSincePrune = 0
  try {
    await pruneLog(db)
  } catch {
    // The entry is already stored; a failed trim must not turn a successful write into an error.
  }
}

/**
 * Ring buffer: keeps the newest `max` entries and deletes the rest.
 *
 * Ordering is by primary key, never by `at`. `++id` is monotonic; `at` comes from the device
 * clock, which on a PDT can be wrong or jump, so trimming by `at` would delete the wrong rows
 * on exactly the day someone needs the log. `Table.limit()` walks the primary key ascending, so
 * the first `count - max` keys ARE the oldest entries, and `primaryKeys()` reads keys only.
 */
export async function pruneLog(db: StockOpsDb, max: number = DIAG_LOG_MAX): Promise<number> {
  const count = await db.syncLog.count()
  if (count <= max) return 0
  const oldest = await db.syncLog.limit(count - max).primaryKeys()
  await db.syncLog.bulkDelete(oldest)
  return oldest.length
}

export async function countLogEntries(db: StockOpsDb): Promise<number> {
  return db.syncLog.count()
}

/** How many entries are warn or error — the figure the diagnostics screen leads with. */
export async function countProblemLogEntries(db: StockOpsDb): Promise<number> {
  return db.syncLog
    .where('level')
    .anyOf([...DIAG_PROBLEM_LEVELS])
    .count()
}

/**
 * Newest entries first, at most `limit` of them.
 *
 * Both branches walk the PRIMARY KEY backwards, which is already newest-first, and let Dexie
 * stop once `limit` rows have been produced. The problem-only branch must NOT use
 * `where('level')`: that walks the LEVEL index, so the order would be by level rather than by
 * time, and an earlier version therefore read every matching row and sorted in memory — up to
 * 2000 rows (stack traces included) materialised and 90% discarded on every re-run of the live
 * query, which fires on every Dexie commit while the screen is open.
 *
 * `filter` is applied before `limit` counts a row, so the limit caps RESULTS, not the scan
 * (locked by the "saringan masalah" case in tests/integration/diag-log.test.ts, where the newest rows
 * are all `info`). The predicate asks DIAG_PROBLEM_LEVELS instead of testing `!== 'info'` so
 * that this list and `countProblemLogEntries` can never disagree about what "a problem" is.
 */
export async function recentLogEntries(
  db: StockOpsDb,
  limit: number,
  onlyProblems = false,
): Promise<LocalSyncLogEntry[]> {
  const newestFirst = db.syncLog.reverse()
  if (!onlyProblems) return newestFirst.limit(limit).toArray()
  return newestFirst
    .filter((row) => DIAG_PROBLEM_LEVELS.includes(row.level))
    .limit(limit)
    .toArray()
}

/** Empties the trail and reports how many entries went. Touches no session and no master data. */
export async function clearLog(db: StockOpsDb): Promise<number> {
  const removed = await db.syncLog.count()
  await db.syncLog.clear()
  return removed
}
