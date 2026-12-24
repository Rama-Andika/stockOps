import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '~/server/db/client'
import { pullChunk } from '~/server/services/pull-service'
import { transferItemRowSchema, transferRowSchema } from '~/core/contracts/schemas'
import { ALL_TEST_SCOPE, FIXTURE, TRANSFER, seedAll, seedTransfer } from './helpers'

beforeEach(async () => {
  await seedAll()
})

afterAll(async () => {
  await closeDb()
})

describe('pull transfer', () => {
  it('mengirim transfer IN TRANSIT ke lokasi tujuan yang diizinkan, tidak terkunci', async () => {
    await seedTransfer()

    const result = await pullChunk('transfers', 0, 100, ALL_TEST_SCOPE)

    expect(result.rows).toHaveLength(1)
    expect(transferRowSchema.parse(result.rows[0])).toMatchObject({
      transferId: TRANSFER.id,
      number: TRANSFER.number,
      locationId: FIXTURE.location.L2,
      fromLocationName: 'BALI MADOLAN',
      locked: false,
    })
  })

  it('tidak mengirim transfer di luar lokasi atau yang sudah tidak IN TRANSIT', async () => {
    await seedTransfer({ status: 'APPROVED' })

    expect((await pullChunk('transfers', 0, 100, ALL_TEST_SCOPE)).rows).toHaveLength(0)

    await getDb().execute(sql`UPDATE pos_transfer SET status = 'IN TRANSIT'`)
    const otherOnly = { locationIds: [FIXTURE.location.L1] }
    expect((await pullChunk('transfers', 0, 100, otherOnly)).rows).toHaveLength(0)
    expect((await pullChunk('transferItems', 0, 100, otherOnly)).rows).toHaveLength(0)
    expect((await pullChunk('transfers', 0, 100, { locationIds: [] })).rows).toHaveLength(0)
  })

  it('menandai terkunci bila stok transit tidak ada atau qty-nya berbeda', async () => {
    await seedTransfer({ withStock: false })
    expect((await pullChunk('transfers', 0, 100, ALL_TEST_SCOPE)).rows[0]?.locked).toBe(true)

    await seedAll()
    await seedTransfer()
    await getDb().execute(sql`UPDATE pos_stock SET qty = 1 WHERE in_out = 1`)
    expect((await pullChunk('transfers', 0, 100, ALL_TEST_SCOPE)).rows[0]?.locked).toBe(true)
  })

  it('baris transfer memakai satuan stok barang', async () => {
    await seedTransfer()

    const result = await pullChunk('transferItems', 0, 100, ALL_TEST_SCOPE)

    expect(result.rows.map((row) => transferItemRowSchema.parse(row))).toEqual([
      {
        transferItemId: TRANSFER.items[0]!.id,
        transferId: TRANSFER.id,
        itemMasterId: FIXTURE.item.I1,
        qty: expect.stringMatching(/^10(\.0+)?$/),
        uomId: FIXTURE.uom.PCS,
      },
      {
        transferItemId: TRANSFER.items[1]!.id,
        transferId: TRANSFER.id,
        itemMasterId: FIXTURE.item.I2,
        qty: expect.stringMatching(/^5(\.0+)?$/),
        uomId: FIXTURE.uom.PCS,
      },
    ])
  })

  it('barang nonaktif tetap diunduh selama ada di transfer yang sedang jalan', async () => {
    const ids = async () =>
      (await pullChunk('items', 0, 100, ALL_TEST_SCOPE)).rows.map((row) => row.itemMasterId)

    expect(await ids()).not.toContain(FIXTURE.item.I3_INACTIVE)
    await seedTransfer({
      items: [{ id: '5044049563451836203', itemMasterId: FIXTURE.item.I3_INACTIVE, qty: 1 }],
    })
    expect(await ids()).toContain(FIXTURE.item.I3_INACTIVE)
  })
})
