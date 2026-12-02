import { describe, expect, it } from 'vitest'
import { createLimiter } from '~/server/db/limiter'

/** A job that stays running until `finish()` is called, so a test controls the timing. */
function controlledJob<T>(value: T) {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  const events: string[] = []
  return {
    job: async () => {
      events.push('start')
      await gate
      events.push('end')
      return value
    },
    finish,
    events,
  }
}

describe('createLimiter', () => {
  it('rejects a limit that is not an integer of at least 1', () => {
    expect(() => createLimiter(0)).toThrow('limit harus berupa integer >= 1')
    expect(() => createLimiter(-2)).toThrow('limit harus berupa integer >= 1')
    expect(() => createLimiter(1.5)).toThrow('limit harus berupa integer >= 1')
  })

  it('returns the value of the job', async () => {
    const limiter = createLimiter(2)
    const result = await limiter.run(async () => 'hasil')
    expect(result.value).toBe('hasil')
    expect(result.waitedMs).toBe(0)
  })

  it('never runs more than `limit` jobs at the same moment', async () => {
    const limiter = createLimiter(2)
    let running = 0
    let highest = 0
    const jobs = Array.from({ length: 8 }, () =>
      limiter.run(async () => {
        running += 1
        highest = Math.max(highest, running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running -= 1
      }),
    )
    await Promise.all(jobs)
    expect(highest).toBe(2)
    expect(running).toBe(0)
  })

  it('lets the waiting jobs start in the order they arrived', async () => {
    const limiter = createLimiter(1)
    const started: string[] = []
    const first = controlledJob('a')
    const pending = [
      limiter.run(async () => {
        started.push('a')
        return first.job()
      }),
      limiter.run(async () => {
        started.push('b')
      }),
      limiter.run(async () => {
        started.push('c')
      }),
    ]
    await Promise.resolve()
    expect(started).toEqual(['a'])
    first.finish()
    await Promise.all(pending)
    expect(started).toEqual(['a', 'b', 'c'])
  })

  it('frees the slot when a job throws, and passes the error on', async () => {
    const limiter = createLimiter(1)
    await expect(
      limiter.run(async () => {
        throw new Error('gagal')
      }),
    ).rejects.toThrow('gagal')
    const next = await limiter.run(async () => 'lanjut')
    expect(next.value).toBe('lanjut')
  })

  it('reports how long a job waited, using the clock it was given', async () => {
    let time = 1000
    const limiter = createLimiter(1, () => time)
    const blocker = controlledJob('x')
    const first = limiter.run(blocker.job)
    const second = limiter.run(async () => 'kedua')
    await Promise.resolve()
    time = 1750
    blocker.finish()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.waitedMs).toBe(0)
    expect(secondResult.waitedMs).toBe(750)
  })

  it('starts the next job only after the running one has ended', async () => {
    const limiter = createLimiter(1)
    const blocker = controlledJob('x')
    const order: string[] = []
    const first = limiter.run(async () => {
      order.push('first-start')
      const value = await blocker.job()
      order.push('first-end')
      return value
    })
    const second = limiter.run(async () => {
      order.push('second-start')
    })
    await Promise.resolve()
    expect(order).toEqual(['first-start'])
    blocker.finish()
    await Promise.all([first, second])
    expect(order).toEqual(['first-start', 'first-end', 'second-start'])
  })
})
