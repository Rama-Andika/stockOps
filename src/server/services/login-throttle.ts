/**
 * Slows down guessing of passwords at the online login.
 *
 * The count is per login ID, kept in memory of this process. It is deliberately NOT per IP
 * address: this app is deployed with and without Docker, behind a proxy and directly on the LAN,
 * and a header with the client address can only be trusted in some of those setups. The price is
 * that someone outside can make one ID wait by failing on purpose; the wait never exceeds
 * LOGIN_MAX_DELAY_MS, and restarting the server clears every count.
 *
 * How it works: the first LOGIN_FREE_FAILURES failures of an ID cost nothing. Each failure after
 * that makes the next attempt wait 1, 2, 4, 8 ... seconds, up to LOGIN_MAX_DELAY_MS. During the
 * wait even the right password is refused, otherwise a guesser could keep trying while "waiting".
 * A successful login clears the count, and a count is forgotten after LOGIN_FORGET_AFTER_MS
 * without a failure.
 */

export const LOGIN_FREE_FAILURES = 3
export const LOGIN_MAX_DELAY_MS = 60_000
export const LOGIN_FORGET_AFTER_MS = 15 * 60_000
/** Upper bound on remembered IDs, so random IDs from an attacker cannot grow the memory. */
export const LOGIN_MAX_ENTRIES = 5000

export type ThrottleOptions = {
  now?: () => number
  freeFailures?: number
  maxDelayMs?: number
  forgetAfterMs?: number
  maxEntries?: number
  /** false turns every method into a no-op (used under Vitest, see auth-service.ts). */
  enabled?: boolean
}

export type ThrottleVerdict = { allowed: true } | { allowed: false; retryAfterSeconds: number }

export type LoginThrottle = {
  /** Call before looking at the password. Does not count anything. */
  check(loginId: string): ThrottleVerdict
  /** Call when an attempt that was allowed turned out to have a wrong ID or password. */
  recordFailure(loginId: string): { failures: number; delaySeconds: number }
  /** Call when the login succeeded. */
  recordSuccess(loginId: string): void
}

/**
 * The key that two spellings of the same ID share. sysuser.login_id is compared by the database
 * with a case-insensitive, accent-insensitive collation that also ignores spaces at the end, so
 * "Admin", "ADMIN", " admin " and "admín" all reach the same user. A count kept per exact text
 * would let a guesser start again at zero by changing the capital letters.
 */
export function normalizeLoginKey(loginId: string): string {
  return loginId.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim()
}

type Entry = { failures: number; blockedUntil: number; lastFailureAt: number }

export function createLoginThrottle(options: ThrottleOptions = {}): LoginThrottle {
  const now = options.now ?? Date.now
  const freeFailures = options.freeFailures ?? LOGIN_FREE_FAILURES
  const maxDelayMs = options.maxDelayMs ?? LOGIN_MAX_DELAY_MS
  const forgetAfterMs = options.forgetAfterMs ?? LOGIN_FORGET_AFTER_MS
  const maxEntries = options.maxEntries ?? LOGIN_MAX_ENTRIES
  const enabled = options.enabled ?? true

  // A Map keeps insertion order, and an entry is re-inserted on every failure, so the first key is
  // always the one whose last failure is the oldest.
  const entries = new Map<string, Entry>()

  function liveEntry(key: string): Entry | undefined {
    const entry = entries.get(key)
    if (!entry) return undefined
    if (now() - entry.lastFailureAt >= forgetAfterMs) {
      entries.delete(key)
      return undefined
    }
    return entry
  }

  return {
    check(loginId) {
      if (!enabled) return { allowed: true }
      const entry = liveEntry(normalizeLoginKey(loginId))
      if (!entry) return { allowed: true }
      const remaining = entry.blockedUntil - now()
      if (remaining <= 0) return { allowed: true }
      return { allowed: false, retryAfterSeconds: Math.ceil(remaining / 1000) }
    },

    recordFailure(loginId) {
      if (!enabled) return { failures: 0, delaySeconds: 0 }
      const key = normalizeLoginKey(loginId)
      const failures = (liveEntry(key)?.failures ?? 0) + 1
      const delayMs =
        failures <= freeFailures
          ? 0
          : Math.min(2 ** (failures - freeFailures - 1) * 1000, maxDelayMs)
      const at = now()
      entries.delete(key)
      entries.set(key, { failures, blockedUntil: at + delayMs, lastFailureAt: at })
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return { failures, delaySeconds: delayMs / 1000 }
    },

    recordSuccess(loginId) {
      if (!enabled) return
      entries.delete(normalizeLoginKey(loginId))
    },
  }
}
