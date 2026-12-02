import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDb } from '~/server/db/client'
import { computeFingerprint } from '~/server/crypto/credentials'
import { runWithLogContext } from '~/server/logging/log-context'
import { captureLogs, resetLoggerForTests } from '~/server/logging/logger-core'
import { syncPush } from '~/server/services/sync-service'
import type { PushInput, ReceiveSessionInput } from '~/core/contracts/schemas'
import { CREDENTIALS, FIXTURE, makeSessionPayload, seedAll } from './helpers'

const NOW = () => new Date('2025-10-26T00:00:00')

function session(overrides: Record<string, unknown> = {}): ReceiveSessionInput {
  return makeSessionPayload(overrides) as unknown as ReceiveSessionInput
}

function pushInput(sessions: ReceiveSessionInput[], withCredential = true): PushInput {
  return {
    deviceId: 'device-test-1',
    sessions,
    credentials: withCredential
      ? [
          {
            userId: FIXTURE.user.ACTIVE,
            loginId: CREDENTIALS.ACTIVE.loginId,
            fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
          },
        ]
      : [],
  }
}

describe('sync-service: server log', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterEach(() => {
    resetLoggerForTests()
  })

  afterAll(async () => {
    await closeDb()
  })

  it('writes one summary line per push, tagged with the request id', async () => {
    const capture = captureLogs()
    await runWithLogContext({ reqId: 'req-summary' }, () =>
      syncPush(pushInput([session()]), { now: NOW }),
    )
    const entries = capture.entries()
    capture.stop()

    const summary = entries.find((entry) => entry.msg === 'push selesai')
    expect(summary).toMatchObject({
      level: 'info',
      scope: 'sync',
      reqId: 'req-summary',
      deviceId: 'device-test-1',
      sessions: 1,
      synced: 1,
      failed: 0,
    })
  })

  it('warns about a session the server did not accept, with its session id and code', async () => {
    const capture = captureLogs()
    await syncPush(pushInput([session({ purchaseId: '999999999' })]), { now: NOW })
    const entries = capture.entries()
    capture.stop()

    expect(entries.find((entry) => entry.msg === 'sesi tidak diterima')).toMatchObject({
      level: 'warn',
      sessionId: '11111111-2222-4333-8444-555555555555',
      code: 'PURCHASE_NOT_FOUND',
    })
    expect(entries.find((entry) => entry.msg === 'push selesai')).toMatchObject({
      synced: 0,
      failed: 1,
    })
  })

  it('warns when the device is not authorized', async () => {
    const capture = captureLogs()
    await syncPush(pushInput([session()], false), { now: NOW })
    const entries = capture.entries()
    capture.stop()

    expect(entries.find((entry) => entry.msg === 'perangkat tidak berwenang')).toMatchObject({
      level: 'warn',
      deviceId: 'device-test-1',
      sessions: 1,
    })
  })

  it('never writes the invoice or delivery order number of a session into the log', async () => {
    const capture = captureLogs()
    await syncPush(pushInput([session({ invoiceNumber: 'INV-RAHASIA-77' })]), { now: NOW })
    const text = capture.lines().join('')
    capture.stop()

    expect(text).not.toContain('INV-RAHASIA-77')
  })
})
