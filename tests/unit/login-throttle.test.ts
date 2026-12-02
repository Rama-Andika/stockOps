import { describe, expect, it } from 'vitest'
import {
  LOGIN_FORGET_AFTER_MS,
  LOGIN_FREE_FAILURES,
  LOGIN_MAX_DELAY_MS,
  LOGIN_MAX_ENTRIES,
  createLoginThrottle,
  normalizeLoginKey,
} from '~/server/services/login-throttle'

/** A throttle with a clock the test moves by hand. */
function setup(options: Parameters<typeof createLoginThrottle>[0] = {}) {
  let time = 1_000_000
  const throttle = createLoginThrottle({ now: () => time, ...options })
  return {
    throttle,
    advance: (ms: number) => {
      time += ms
    },
  }
}

describe('login throttle: the numbers', () => {
  it('has the agreed values', () => {
    expect(LOGIN_FREE_FAILURES).toBe(3)
    expect(LOGIN_MAX_DELAY_MS).toBe(60_000)
    expect(LOGIN_FORGET_AFTER_MS).toBe(15 * 60_000)
    expect(LOGIN_MAX_ENTRIES).toBe(5000)
  })
})

describe('normalizeLoginKey', () => {
  it('makes capitals, outer spaces and accents irrelevant', () => {
    const keys = ['admin', 'Admin', 'ADMIN', ' admin ', 'admin  ', 'admín', 'ÁDMIN'].map(
      normalizeLoginKey,
    )
    expect(new Set(keys)).toEqual(new Set(['admin']))
  })

  it('keeps different IDs apart', () => {
    expect(normalizeLoginKey('100318')).not.toBe(normalizeLoginKey('100319'))
    expect(normalizeLoginKey('ad min')).not.toBe(normalizeLoginKey('admin'))
  })
})

describe('createLoginThrottle', () => {
  it('lets an unknown ID through', () => {
    const { throttle } = setup()
    expect(throttle.check('budi')).toEqual({ allowed: true })
  })

  it('charges nothing for the first 3 failures', () => {
    const { throttle } = setup()
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(throttle.check('budi')).toEqual({ allowed: true })
      expect(throttle.recordFailure('budi')).toEqual({ failures: attempt, delaySeconds: 0 })
    }
    expect(throttle.check('budi')).toEqual({ allowed: true })
  })

  it('makes the next attempt wait 1, 2, 4, 8 ... seconds after the 4th failure on', () => {
    const { throttle, advance } = setup()
    for (let failure = 1; failure <= 3; failure += 1) throttle.recordFailure('budi')
    const delays: number[] = []
    for (let failure = 4; failure <= 9; failure += 1) {
      delays.push(throttle.recordFailure('budi').delaySeconds)
      advance(100_000) // long enough to pass the wait, short enough not to be forgotten
    }
    expect(delays).toEqual([1, 2, 4, 8, 16, 32])
  })

  it('never makes anyone wait longer than the maximum', () => {
    const { throttle } = setup({ forgetAfterMs: 10 ** 12 })
    let last = 0
    for (let failure = 1; failure <= 30; failure += 1)
      last = throttle.recordFailure('budi').delaySeconds
    expect(last).toBe(60)
  })

  it('refuses during the wait and says how many seconds are left, rounded up', () => {
    const { throttle, advance } = setup()
    for (let failure = 1; failure <= 5; failure += 1) throttle.recordFailure('budi') // wait is now 2 s
    expect(throttle.check('budi')).toEqual({ allowed: false, retryAfterSeconds: 2 })
    advance(500)
    expect(throttle.check('budi')).toEqual({ allowed: false, retryAfterSeconds: 2 })
    advance(1000)
    expect(throttle.check('budi')).toEqual({ allowed: false, retryAfterSeconds: 1 })
  })

  it('lets the next attempt through when the wait is over', () => {
    const { throttle, advance } = setup()
    for (let failure = 1; failure <= 4; failure += 1) throttle.recordFailure('budi') // wait 1 s
    expect(throttle.check('budi').allowed).toBe(false)
    advance(1000)
    expect(throttle.check('budi')).toEqual({ allowed: true })
  })

  it('clears the count after a successful login', () => {
    const { throttle } = setup()
    for (let failure = 1; failure <= 6; failure += 1) throttle.recordFailure('budi')
    expect(throttle.check('budi').allowed).toBe(false)
    throttle.recordSuccess('budi')
    expect(throttle.check('budi')).toEqual({ allowed: true })
    expect(throttle.recordFailure('budi')).toEqual({ failures: 1, delaySeconds: 0 })
  })

  it('takes back one failure with forgive, and the wait that failure started', () => {
    const { throttle } = setup()
    for (let failure = 1; failure <= 4; failure += 1) throttle.recordFailure('budi')
    expect(throttle.check('budi').allowed).toBe(false)
    throttle.forgive('budi')
    expect(throttle.check('budi')).toEqual({ allowed: true })
    expect(throttle.recordFailure('budi')).toEqual({ failures: 4, delaySeconds: 1 })
  })

  it('forgets the ID completely when its only failure is forgiven, and ignores an unknown ID', () => {
    const { throttle } = setup()
    throttle.forgive('niemand')
    throttle.recordFailure('budi')
    throttle.forgive('budi')
    expect(throttle.recordFailure('budi')).toEqual({ failures: 1, delaySeconds: 0 })
  })

  it('forgets a count after 15 minutes without a failure', () => {
    const { throttle, advance } = setup()
    for (let failure = 1; failure <= 8; failure += 1) throttle.recordFailure('budi')
    advance(LOGIN_FORGET_AFTER_MS)
    expect(throttle.check('budi')).toEqual({ allowed: true })
    expect(throttle.recordFailure('budi')).toEqual({ failures: 1, delaySeconds: 0 })
  })

  it('keeps different IDs apart', () => {
    const { throttle } = setup()
    for (let failure = 1; failure <= 6; failure += 1) throttle.recordFailure('budi')
    expect(throttle.check('budi').allowed).toBe(false)
    expect(throttle.check('siti')).toEqual({ allowed: true })
  })

  it('counts "Budi", "BUDI" and " budi " as one ID, so changing capitals does not start over', () => {
    const { throttle } = setup()
    throttle.recordFailure('Budi')
    throttle.recordFailure('BUDI')
    throttle.recordFailure(' budi ')
    expect(throttle.recordFailure('bUdÍ')).toEqual({ failures: 4, delaySeconds: 1 })
    expect(throttle.check('budi').allowed).toBe(false)
  })

  it('remembers at most maxEntries IDs and drops the one with the oldest failure first', () => {
    const { throttle, advance } = setup({ maxEntries: 3 })
    for (const id of ['a', 'b', 'c']) {
      for (let failure = 1; failure <= 5; failure += 1) throttle.recordFailure(id)
      advance(10)
    }
    expect(throttle.check('a').allowed).toBe(false)
    for (let failure = 1; failure <= 5; failure += 1) throttle.recordFailure('d') // pushes out "a"
    expect(throttle.check('a')).toEqual({ allowed: true })
    expect(throttle.check('b').allowed).toBe(false)
    expect(throttle.check('d').allowed).toBe(false)
  })

  it('does nothing at all when it is disabled', () => {
    const { throttle } = setup({ enabled: false })
    for (let failure = 1; failure <= 20; failure += 1) {
      expect(throttle.recordFailure('budi')).toEqual({ failures: 0, delaySeconds: 0 })
    }
    expect(throttle.check('budi')).toEqual({ allowed: true })
  })
})
