import { beforeEach, describe, expect, it } from 'vitest'
import { invalidateCache, memoize } from '~/server/db/cache'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  invalidateCache()
})

describe('memoize', () => {
  it('menjalankan pabrik sekali untuk banyak pemanggil bersamaan', async () => {
    let runs = 0
    const factory = async () => {
      runs += 1
      await wait(30)
      return 'nilai'
    }

    const results = await Promise.all(
      Array.from({ length: 20 }, () => memoize('k', 10_000, factory)),
    )

    expect(runs).toBe(1)
    expect(results).toEqual(Array.from({ length: 20 }, () => 'nilai'))
  })

  it('memakai hasil tersimpan selama TTL dan menghitung ulang sesudahnya', async () => {
    let runs = 0
    const factory = async () => {
      runs += 1
      return runs
    }

    expect(await memoize('k', 40, factory)).toBe(1)
    expect(await memoize('k', 40, factory)).toBe(1)
    await wait(70)
    expect(await memoize('k', 40, factory)).toBe(2)
  })

  it('tidak menyimpan pabrik yang gagal, dan pemanggilan berikutnya mencoba lagi', async () => {
    let runs = 0
    const factory = async () => {
      runs += 1
      if (runs === 1) throw new Error('gagal sekali')
      return 'ok'
    }

    await expect(memoize('k', 10_000, factory)).rejects.toThrow('gagal sekali')
    expect(await memoize('k', 10_000, factory)).toBe('ok')
    expect(runs).toBe(2)
  })

  it('semua pemanggil bersamaan menerima kegagalan yang sama dan tidak ada yang macet', async () => {
    const factory = async () => {
      await wait(20)
      throw new Error('mati')
    }

    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () => memoize('k', 10_000, factory)),
    )

    expect(outcomes.every((outcome) => outcome.status === 'rejected')).toBe(true)
  })

  it('invalidasi di tengah perhitungan: hasil lama dijawab ke pemanggilnya tetapi tidak disimpan', async () => {
    let runs = 0
    const slow = async () => {
      runs += 1
      await wait(40)
      return 'lama'
    }
    const fresh = async () => {
      runs += 1
      return 'baru'
    }

    const first = memoize('k', 10_000, slow)
    await wait(5)
    invalidateCache('k')

    expect(await first).toBe('lama')
    // Not stored: the next call computes again instead of returning 'lama'.
    expect(await memoize('k', 10_000, fresh)).toBe('baru')
    expect(runs).toBe(2)
  })

  it('kunci yang berbeda dihitung sendiri-sendiri', async () => {
    let runs = 0
    const factory = async () => {
      runs += 1
      await wait(20)
      return runs
    }

    await Promise.all([memoize('a', 10_000, factory), memoize('b', 10_000, factory)])

    expect(runs).toBe(2)
  })

  it('invalidateCache dengan awalan hanya menghapus kunci yang cocok', async () => {
    let runsA = 0
    let runsB = 0
    await memoize('aa:1', 10_000, async () => ++runsA)
    await memoize('bb:1', 10_000, async () => ++runsB)

    invalidateCache('aa')

    await memoize('aa:1', 10_000, async () => ++runsA)
    await memoize('bb:1', 10_000, async () => ++runsB)
    expect(runsA).toBe(2)
    expect(runsB).toBe(1)
  })
})
