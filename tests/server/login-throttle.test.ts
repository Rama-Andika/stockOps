import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '~/server/db/client'
import { closeDb } from '~/server/db/client'
import { captureLogs } from '~/server/logging/logger-core'
import { loginOnline } from '~/server/services/auth-service'
import { createLoginThrottle } from '~/server/services/login-throttle'
import { CREDENTIALS, seedAll } from './helpers'

const GOOD = { loginId: CREDENTIALS.ACTIVE.loginId, password: CREDENTIALS.ACTIVE.password }

/** A throttle with the real numbers and a clock the test moves by hand. */
function setup() {
  let time = 5_000_000
  const throttle = createLoginThrottle({ now: () => time })
  return {
    throttle,
    advance: (ms: number) => {
      time += ms
    },
    login: (loginId: string, password: string, db?: Database) =>
      loginOnline({ loginId, password, deviceId: 'device-1' }, db, throttle),
  }
}

/** A database whose every query fails the way a refused connection does. */
function unreachableDb(): Database {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3310'), {
    code: 'ECONNREFUSED',
  })
  return {
    select: () => {
      throw refused
    },
  } as unknown as Database
}

/**
 * Fails `times` logins in a row and expects each one to be answered as a plain wrong password.
 * From the 5th attempt on, the previous failure has started a wait, so a test that goes that far
 * passes a `pause` that moves the clock past it. `pause` runs between two attempts, never after
 * the last one, so the caller still stands inside the wait that the last failure started.
 */
async function failMany(
  login: (id: string, password: string) => ReturnType<typeof loginOnline>,
  id: string,
  times: number,
  pause: () => void = () => {},
) {
  for (let attempt = 0; attempt < times; attempt += 1) {
    if (attempt > 0) pause()
    const result = await login(id, 'salah-total')
    expect(result.ok === false && result.code).toBe('INVALID_CREDENTIALS')
  }
}

describe('loginOnline: login throttle', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  it('answers the first 4 wrong passwords as usual, then makes the next attempt wait', async () => {
    const { login } = setup()
    await failMany(login, GOOD.loginId, 4)

    const refused = await login(GOOD.loginId, 'salah-lagi')
    expect(refused).toEqual({
      ok: false,
      code: 'RATE_LIMITED',
      message: 'Terlalu banyak percobaan. Coba lagi dalam 1 detik.',
    })
  })

  it('refuses even the RIGHT password during the wait, so waiting cannot be used to keep guessing', async () => {
    const { login } = setup()
    await failMany(login, GOOD.loginId, 4)

    const result = await login(GOOD.loginId, GOOD.password)
    expect(result.ok === false && result.code).toBe('RATE_LIMITED')
  })

  it('lets the right password in once the wait is over, and then forgets the failures', async () => {
    const { login, advance } = setup()
    await failMany(login, GOOD.loginId, 4)
    advance(1000)

    const result = await login(GOOD.loginId, GOOD.password)
    expect(result.ok).toBe(true)
    // Cleared: four more failures are free again.
    await failMany(login, GOOD.loginId, 4)
  })

  it('counts "GEDESUJANA" and " gedesujana " as the same ID', async () => {
    const { login } = setup()
    await login('GEDESUJANA', 'salah-1')
    await login(' gedesujana ', 'salah-2')
    await login('gedesujana', 'salah-3')
    await login('GedeSujana', 'salah-4')

    const result = await login('gedesujana', GOOD.password)
    expect(result.ok === false && result.code).toBe('RATE_LIMITED')
  })

  it('also slows down an ID that does not exist, so nobody can tell which IDs are real', async () => {
    const { login } = setup()
    await failMany(login, 'tidak-ada', 4)
    const result = await login('tidak-ada', 'apa-saja')
    expect(result.ok === false && result.code).toBe('RATE_LIMITED')
  })

  it('does not count a database failure as a wrong password', async () => {
    const { login } = setup()
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const result = await login(GOOD.loginId, 'apa-saja', unreachableDb())
      expect(result.ok === false && result.code).toBe('SERVER_ERROR')
    }
    const result = await login(GOOD.loginId, GOOD.password)
    expect(result.ok).toBe(true)
  })

  it('lets only the first 4 of many simultaneous guesses reach the password check', async () => {
    const { login } = setup()
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) => login(GOOD.loginId, `salah-${index}`)),
    )
    const codes = results.map((result) => (result.ok ? 'OK' : result.code))
    // 3 free attempts, and the 4th one starts the wait that the other 46 run into.
    expect(codes.filter((code) => code === 'INVALID_CREDENTIALS')).toHaveLength(4)
    expect(codes.filter((code) => code === 'RATE_LIMITED')).toHaveLength(46)
  })

  it('does not affect other IDs', async () => {
    const { login } = setup()
    await failMany(login, GOOD.loginId, 4)
    const blocked = await login(GOOD.loginId, GOOD.password)
    expect(blocked.ok === false && blocked.code).toBe('RATE_LIMITED')
    const other = await login(CREDENTIALS.ACTIVE_2.loginId, CREDENTIALS.ACTIVE_2.password)
    expect(other.ok).toBe(true)
  })

  it('logs one warning per counted failure once it costs time, without the password', async () => {
    const { login, advance } = setup()
    const capture = captureLogs()
    try {
      await failMany(login, GOOD.loginId, 5, () => advance(100_000))
      await login(GOOD.loginId, 'ditolak') // refused: not logged
      const warnings = capture.entries().filter((entry) => entry.level === 'warn')
      expect(warnings).toHaveLength(2) // failures 4 and 5
      expect(warnings[0]).toMatchObject({
        scope: 'auth',
        loginId: GOOD.loginId,
        code: 'RATE_LIMITED',
        attempts: 4,
      })
      expect(JSON.stringify(capture.lines())).not.toContain('salah-total')
    } finally {
      capture.stop()
    }
  })
})
