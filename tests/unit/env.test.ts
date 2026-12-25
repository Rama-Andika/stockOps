import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  assertDistinctAppIdx,
  assertProductionSecrets,
  isProductionRuntime,
  serverEnv,
  type ServerEnv,
} from '~/server/env'

const STRONG_SECRET = 'k'.repeat(40)
const RAW_OK = { DB_USER: 'stockops', DB_PASSWORD: 'rahasia', DB_NAME: 'erp' }

function envWith(secret: string): ServerEnv {
  return { ...serverEnv, credentialHmacSecret: secret }
}

describe('assertDistinctAppIdx', () => {
  const idx = (pdtAppIdx: number, adminAppIdx: number) =>
    ({ pdtAppIdx, adminAppIdx }) as unknown as ServerEnv

  it('menolak indeks yang sama dan indeks yang dipakai riwayat sesi', () => {
    expect(() => assertDistinctAppIdx(idx(2, 1))).not.toThrow()
    expect(() => assertDistinctAppIdx(idx(2, 2))).toThrow('tidak boleh sama')
    expect(() => assertDistinctAppIdx(idx(3, 1))).toThrow('riwayat sesi')
    expect(() => assertDistinctAppIdx(idx(2, 3))).toThrow('riwayat sesi')
  })
})

describe('assertProductionSecrets', () => {
  it('lolos untuk secret kuat & kredensial DB yang diisi eksplisit', () => {
    expect(() => assertProductionSecrets(envWith(STRONG_SECRET), RAW_OK)).not.toThrow()
  })

  it('menolak secret default pengembangan', () => {
    expect(() => assertProductionSecrets(envWith('stockops-dev-secret'), RAW_OK)).toThrow(
      /CREDENTIAL_HMAC_SECRET/,
    )
  })

  it('menolak placeholder dari .env.example', () => {
    expect(() =>
      assertProductionSecrets(envWith('ganti-dengan-kunci-rahasia-anda'), RAW_OK),
    ).toThrow(/CREDENTIAL_HMAC_SECRET/)
  })

  it('menolak kunci contoh di stockops.env.example, supaya kunci yang lupa diisi tidak dipakai', () => {
    const example = readFileSync(
      fileURLToPath(new URL('../../stockops.env.example', import.meta.url)),
      'utf8',
    )
    const secret = /^CREDENTIAL_HMAC_SECRET=(.*)$/m.exec(example)?.[1] ?? ''
    expect(secret).not.toBe('')
    expect(() => assertProductionSecrets(envWith(secret), RAW_OK)).toThrow(/CREDENTIAL_HMAC_SECRET/)
    // Compose forces NODE_ENV itself; under systemd a line here would override the unit file and
    // could switch the production checks off.
    expect(example).not.toMatch(/^NODE_ENV=/m)
  })

  it('menolak secret yang terlalu pendek', () => {
    expect(() => assertProductionSecrets(envWith('pendek'), RAW_OK)).toThrow(
      /CREDENTIAL_HMAC_SECRET/,
    )
  })

  it('menolak bila DB_PASSWORD tidak diisi', () => {
    expect(() =>
      assertProductionSecrets(envWith(STRONG_SECRET), { DB_USER: 'stockops', DB_NAME: 'erp' }),
    ).toThrow(/DB_PASSWORD/)
  })
})

describe('isProductionRuntime', () => {
  it('hanya true bila NODE_ENV = production', () => {
    expect(isProductionRuntime({ NODE_ENV: 'production' })).toBe(true)
    expect(isProductionRuntime({ NODE_ENV: 'test' })).toBe(false)
    expect(isProductionRuntime({})).toBe(false)
  })
})
