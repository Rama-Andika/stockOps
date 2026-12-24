import { describe, expect, it } from 'vitest'
import { serverLockName } from '~/server/db/client'
import { retryTransaction } from '~/server/services/transfer-sync-service'

describe('nama lock database', () => {
  it('berbeda per database dan tidak melewati 64 karakter', () => {
    const long = `stockops:sess:${'x'.repeat(64)}`

    expect(serverLockName(long, 'tenant_a')).not.toBe(serverLockName(long, 'tenant_b'))
    expect(serverLockName(long, 'tenant_a')).toBe(serverLockName(long, 'tenant_a'))
    expect(serverLockName(long, 'tenant_a').length).toBeLessThanOrEqual(64)
  })
})

describe('ulang transaksi', () => {
  const failing = (code: string, times: number) => {
    let calls = 0
    return {
      run: async () => {
        calls += 1
        if (calls <= times) throw Object.assign(new Error(code), { cause: { code } })
        return calls
      },
      calls: () => calls,
    }
  }

  it('mengulang setelah deadlock atau nomor bentrok', async () => {
    await expect(retryTransaction(failing('ER_LOCK_DEADLOCK', 1).run)).resolves.toBe(2)
    await expect(retryTransaction(failing('ER_DUP_ENTRY', 2).run)).resolves.toBe(3)
  })

  it('berhenti setelah tiga percobaan, dan tidak mengulang galat lain', async () => {
    const stuck = failing('ER_LOCK_DEADLOCK', 9)
    await expect(retryTransaction(stuck.run)).rejects.toThrow('ER_LOCK_DEADLOCK')
    expect(stuck.calls()).toBe(3)

    const other = failing('ER_BAD_FIELD_ERROR', 9)
    await expect(retryTransaction(other.run)).rejects.toThrow('ER_BAD_FIELD_ERROR')
    expect(other.calls()).toBe(1)
  })
})
