import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '~/server/db/client'
import { invalidateCache } from '~/server/db/cache'
import { computeFingerprint } from '~/server/crypto/credentials'
import { pullInputSchema } from '~/core/contracts/schemas'
import { UNAUTHORIZED_MESSAGE } from '~/server/services/auth-service'
import { pullChunk, pullForDevice } from '~/server/services/pull-service'
import { ALL_TEST_SCOPE, CREDENTIALS, FIXTURE, grantLocations, seedAll } from './helpers'

describe('pull-service', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  describe('purchases', () => {
    it('hanya menarik PO berstatus CHECKED', async () => {
      const result = await pullChunk('purchases', 0, 100, ALL_TEST_SCOPE)
      expect(result.total).toBe(2)
      expect(result.rows.every((row) => row.status === 'CHECKED')).toBe(true)
      expect(result.rows.map((row) => row.purchaseId)).not.toContain(FIXTURE.purchase.DRAFT)
    })

    it('menyertakan nama vendor hasil join', async () => {
      const result = await pullChunk('purchases', 0, 100, ALL_TEST_SCOPE)
      const row = result.rows.find((r) => r.purchaseId === FIXTURE.purchase.CHECKED)
      expect(row?.vendorName).toBe('BALI LESTARI KOSMETIK')
      expect(row?.number).toBe('PO10250001')
    })

    it('menarik PO dari semua lokasi yang ada di scope', async () => {
      const result = await pullChunk('purchases', 0, 100, ALL_TEST_SCOPE)
      expect(result.rows.map((row) => row.purchaseId)).toContain(FIXTURE.purchase.CHECKED_OTHER_LOC)
      expect(result.rows.map((row) => row.locationId)).toContain(FIXTURE.location.L2)
    })

    it('pagination bertahap (chunking) berjalan benar', async () => {
      const first = await pullChunk('purchases', 0, 1, ALL_TEST_SCOPE)
      expect(first.rows).toHaveLength(1)
      expect(first.nextOffset).toBe(1)
      expect(first.total).toBe(2)

      const second = await pullChunk('purchases', 1, 1, ALL_TEST_SCOPE)
      expect(second.rows).toHaveLength(1)
      expect(second.nextOffset).toBeNull()

      const beyond = await pullChunk('purchases', 2, 1, ALL_TEST_SCOPE)
      expect(beyond.rows).toHaveLength(0)
      expect(beyond.nextOffset).toBeNull()
    })
  })

  describe('purchaseItems', () => {
    it('hanya item milik PO CHECKED', async () => {
      const result = await pullChunk('purchaseItems', 0, 100, ALL_TEST_SCOPE)
      const ids = result.rows.map((row) => row.purchaseItemId)
      expect(ids).toContain(FIXTURE.purchaseItem.PI1)
      expect(ids).not.toContain(FIXTURE.purchaseItem.PI_DRAFT)
    })

    it('receivedQty = 0 bila belum ada penerimaan', async () => {
      const result = await pullChunk('purchaseItems', 0, 100, ALL_TEST_SCOPE)
      const row = result.rows.find((r) => r.purchaseItemId === FIXTURE.purchaseItem.PI1)
      expect(Number(row?.receivedQty)).toBe(0)
    })

    it('receivedQty mencerminkan total lintas dokumen', async () => {
      await getDb().execute(sql`
        INSERT INTO pos_receive
          (receive_id, status, number, counter, prefix_number, purchase_id, vendor_id, location_id, user_id)
        VALUES
          (1441151880758558720, 'DRAFT', 'IN10250099', 99, 'IN1025', ${FIXTURE.purchase.CHECKED}, ${FIXTURE.vendor.V1}, ${FIXTURE.location.L1}, ${FIXTURE.user.ACTIVE})
      `)
      await getDb().execute(sql`
        INSERT INTO pos_receive_item
          (receive_item_id, receive_id, purchase_item_id, item_master_id, qty, uom_id, uom_purchase_id, qty_purchase, conv_unit)
        VALUES
          (1441151880758558721, 1441151880758558720, ${FIXTURE.purchaseItem.PI1}, ${FIXTURE.item.I1}, 4, ${FIXTURE.uom.PCS}, ${FIXTURE.uom.KARTON}, 48, 12),
          (1441151880758558722, 1441151880758558720, ${FIXTURE.purchaseItem.PI1}, ${FIXTURE.item.I1}, 1.5, ${FIXTURE.uom.PCS}, ${FIXTURE.uom.KARTON}, 18, 12)
      `)
      invalidateCache()

      const result = await pullChunk('purchaseItems', 0, 100, ALL_TEST_SCOPE)
      const row = result.rows.find((r) => r.purchaseItemId === FIXTURE.purchaseItem.PI1)
      expect(Number(row?.receivedQty)).toBe(5.5)
    })
  })

  describe('data master lain', () => {
    it('items hanya yang is_active = 1', async () => {
      const result = await pullChunk('items', 0, 100, ALL_TEST_SCOPE)
      expect(result.total).toBe(2)
      expect(result.rows.map((row) => row.itemMasterId)).not.toContain(FIXTURE.item.I3_INACTIVE)
    })

    it('items menyertakan barcode & satuan', async () => {
      const result = await pullChunk('items', 0, 100, ALL_TEST_SCOPE)
      const row = result.rows.find((r) => r.itemMasterId === FIXTURE.item.I1)
      expect(row?.barcode).toBe('22001771')
      expect(row?.barcode2).toBe('899123')
      expect(row?.uomStockId).toBe(FIXTURE.uom.PCS)
    })

    it('units', async () => {
      const result = await pullChunk('units', 0, 100, ALL_TEST_SCOPE)
      expect(result.total).toBe(3)
      expect(result.rows.map((row) => row.unit)).toEqual(['PCS', 'KARTON', 'PACK'])
    })

    it('vendors', async () => {
      const result = await pullChunk('vendors', 0, 100, ALL_TEST_SCOPE)
      expect(result.total).toBe(1)
      expect(result.rows[0]?.name).toBe('BALI LESTARI KOSMETIK')
      expect(String(result.rows[0]?.dueDate)).toBe('30')
    })

    it('vendorItems untuk konversi satuan', async () => {
      const result = await pullChunk('vendorItems', 0, 100, ALL_TEST_SCOPE)
      expect(result.total).toBe(2)
      const row = result.rows.find((r) => r.itemMasterId === FIXTURE.item.I1)
      expect(Number(row?.convQty)).toBe(12)
      expect(row?.uomPurchase).toBe(FIXTURE.uom.KARTON)
    })

    it('jenis pull yang tidak dikenal ditolak', async () => {
      await expect(pullChunk('tidak-ada' as never, 0, 10, ALL_TEST_SCOPE)).rejects.toThrow()
    })
  })

  describe('lingkup lokasi', () => {
    it('scope [L1] hanya menarik PO di L1 dan menjaga presisi ID besar', async () => {
      const result = await pullChunk('purchases', 0, 100, { locationIds: [FIXTURE.location.L1] })
      expect(result.total).toBe(1)
      expect(result.rows).toHaveLength(1)
      expect(result.rows[0]?.purchaseId).toBe(FIXTURE.purchase.CHECKED)
      expect(result.rows[0]?.locationId).toBe('5044048676177565078')
    })

    it('scope [L2] hanya menarik PO di L2', async () => {
      const result = await pullChunk('purchases', 0, 100, { locationIds: [FIXTURE.location.L2] })
      expect(result.total).toBe(1)
      expect(result.rows).toHaveLength(1)
      expect(result.rows[0]?.purchaseId).toBe(FIXTURE.purchase.CHECKED_OTHER_LOC)
    })

    it('scope kosong mengembalikan nol PO tanpa error', async () => {
      const result = await pullChunk('purchases', 0, 100, { locationIds: [] })
      expect(result.rows).toEqual([])
      expect(result.total).toBe(0)
      expect(result.nextOffset).toBeNull()
    })

    it('purchaseItems disaring menurut scope lokasi', async () => {
      const l1Items = await pullChunk('purchaseItems', 0, 100, {
        locationIds: [FIXTURE.location.L1],
      })
      const l1Ids = l1Items.rows.map((row) => row.purchaseItemId)
      expect(l1Ids).toContain(FIXTURE.purchaseItem.PI1)
      expect(l1Ids).not.toContain(FIXTURE.purchaseItem.PI_OTHER)

      const emptyItems = await pullChunk('purchaseItems', 0, 100, { locationIds: [] })
      expect(emptyItems.rows).toEqual([])
      expect(emptyItems.total).toBe(0)
    })

    it('jenis locations menarik detail Lokasi saja dengan pagination dan tanpa Business Type', async () => {
      const all = await pullChunk('locations', 0, 100, ALL_TEST_SCOPE)
      expect(all.total).toBe(2)
      expect(all.rows).toEqual([
        { locationId: FIXTURE.location.L2, name: 'CM TAMAN GRIYA' },
        { locationId: FIXTURE.location.L1, name: 'BALI MADOLAN' },
      ])
      expect(all.rows.some((row) => row.name === 'Retail')).toBe(false)

      const page1 = await pullChunk('locations', 0, 1, ALL_TEST_SCOPE)
      expect(page1.rows).toHaveLength(1)
      expect(page1.nextOffset).toBe(1)
      const page2 = await pullChunk('locations', 1, 1, ALL_TEST_SCOPE)
      expect(page2.rows).toHaveLength(1)
      expect(page2.nextOffset).toBeNull()
    })

    describe('pullForDevice', () => {
      const credActive = {
        userId: FIXTURE.user.ACTIVE,
        loginId: CREDENTIALS.ACTIVE.loginId,
        fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
      }
      const credActive2 = {
        userId: FIXTURE.user.ACTIVE_2,
        loginId: CREDENTIALS.ACTIVE_2.loginId,
        fingerprint: computeFingerprint(CREDENTIALS.ACTIVE_2.password),
      }

      it('menggunakan akses user untuk menyaring purchases', async () => {
        await grantLocations(FIXTURE.user.ACTIVE, [FIXTURE.location.L1])
        const result = await pullForDevice({
          kind: 'purchases',
          offset: 0,
          limit: 100,
          credentials: [credActive],
        })
        expect(result.total).toBe(1)
        expect(result.rows[0]?.purchaseId).toBe(FIXTURE.purchase.CHECKED)
      })

      it('menggabungkan akses beberapa user valid di perangkat yang sama', async () => {
        await grantLocations(FIXTURE.user.ACTIVE, [FIXTURE.location.L1])
        await grantLocations(FIXTURE.user.ACTIVE_2, [FIXTURE.location.L2])
        const result = await pullForDevice({
          kind: 'purchases',
          offset: 0,
          limit: 100,
          credentials: [credActive, credActive2],
        })
        expect(result.total).toBe(2)
      })

      it('user tanpa akses mendapat nol PO tanpa melempar error', async () => {
        await grantLocations(FIXTURE.user.ACTIVE, [])
        const result = await pullForDevice({
          kind: 'purchases',
          offset: 0,
          limit: 100,
          credentials: [credActive],
        })
        expect(result.rows).toEqual([])
        expect(result.total).toBe(0)
      })

      it('menolak daftar kredensial kosong', async () => {
        await expect(
          pullForDevice({ kind: 'purchases', offset: 0, limit: 100, credentials: [] }),
        ).rejects.toThrow(UNAUTHORIZED_MESSAGE)
      })

      it('menolak kredensial dengan fingerprint salah', async () => {
        await expect(
          pullForDevice({
            kind: 'purchases',
            offset: 0,
            limit: 100,
            credentials: [{ ...credActive, fingerprint: 'salah' }],
          }),
        ).rejects.toThrow(UNAUTHORIZED_MESSAGE)
      })

      it('data master (units) tetap ditarik walau user tidak punya akses lokasi', async () => {
        await grantLocations(FIXTURE.user.ACTIVE, [])
        const result = await pullForDevice({
          kind: 'units',
          offset: 0,
          limit: 100,
          credentials: [credActive],
        })
        expect(result.total).toBe(3)
      })
    })
  })

  describe('paginasi keyset', () => {
    /** Adds active items 7000001..70000NN to the two active fixture items (4000001, 4000002). */
    async function insertItems(count: number) {
      const rows = Array.from({ length: count }, (_, index) => {
        const id = 7_000_001 + index
        return `(${id}, 'C${id}', 'B${id}', NULL, NULL, 'BARANG UJI ${id}', ${FIXTURE.uom.PCS}, ${FIXTURE.uom.KARTON}, 1)`
      })
      await getDb().execute(
        sql.raw(
          `INSERT INTO pos_item_master (item_master_id, code, barcode, barcode_2, barcode_3, name, uom_stock_id, uom_purchase_id, is_active) VALUES ${rows.join(',')}`,
        ),
      )
    }

    const ids = (rows: Array<Record<string, unknown>>) =>
      rows.map((row) => String(row.itemMasterId))

    it('chunk pertama (tanpa after) tetap memberi total, nextOffset, dan nextAfter', async () => {
      await insertItems(8) // 2 + 8 = 10 active items
      const first = await pullChunk('items', 0, 3, ALL_TEST_SCOPE)

      expect(first.total).toBe(10)
      expect(first.rows).toHaveLength(3)
      expect(first.nextOffset).toBe(3)
      expect(first.nextAfter).toBe(String(first.rows[2]?.itemMasterId))
    })

    it('berjalan sampai habis dengan keyset: tiap baris tepat sekali, urut, tanpa total', async () => {
      await insertItems(8)
      const first = await pullChunk('items', 0, 3, ALL_TEST_SCOPE)
      const seen = ids(first.rows)
      let after = first.nextAfter ?? null
      const afterChunks: Array<Awaited<ReturnType<typeof pullChunk>>> = []

      while (after !== null) {
        const chunk = await pullChunk('items', 0, 3, ALL_TEST_SCOPE, getDb(), after)
        afterChunks.push(chunk)
        seen.push(...ids(chunk.rows))
        after = chunk.nextAfter ?? null
      }

      expect(seen).toEqual([
        '4000001',
        '4000002',
        '7000001',
        '7000002',
        '7000003',
        '7000004',
        '7000005',
        '7000006',
        '7000007',
        '7000008',
      ])
      expect(new Set(seen).size).toBe(seen.length)
      for (const chunk of afterChunks) {
        expect(chunk.total).toBe(0)
        expect(chunk.nextOffset).toBeNull()
      }
      expect(afterChunks.at(-1)?.nextAfter).toBeNull()
    })

    it('tidak melewatkan barang bila ada yang dinonaktifkan di antara dua chunk', async () => {
      await insertItems(8)
      const first = await pullChunk('items', 0, 3, ALL_TEST_SCOPE)
      // The ERP deactivates a row that is already inside the first chunk. With OFFSET, the second chunk
      // would now start one row too far and skip 7000002.
      await getDb().execute(
        sql`UPDATE pos_item_master SET is_active = 0 WHERE item_master_id = 4000001`,
      )

      const second = await pullChunk(
        'items',
        0,
        3,
        ALL_TEST_SCOPE,
        getDb(),
        first.nextAfter ?? null,
      )

      expect(ids(second.rows)).toEqual(['7000002', '7000003', '7000004'])
    })

    it.each([
      ['purchases', 'purchaseId'],
      ['purchaseItems', 'purchaseItemId'],
      ['items', 'itemMasterId'],
      ['units', 'uomId'],
      ['vendorItems', 'vendorItemId'],
      ['locations', 'locationId'],
    ] as const)(
      '%s: nextAfter adalah kunci baris terakhir bila masih ada chunk',
      async (kind, field) => {
        const first = await pullChunk(kind, 0, 1, ALL_TEST_SCOPE)

        expect(first.rows).toHaveLength(1)
        expect(first.nextAfter).toBe(String(first.rows[0]?.[field]))

        const second = await pullChunk(kind, 0, 1, ALL_TEST_SCOPE, getDb(), first.nextAfter ?? null)
        expect(second.rows).toHaveLength(1)
        expect(String(second.rows[0]?.[field])).not.toBe(String(first.rows[0]?.[field]))
      },
    )

    it('jenis dengan satu baris: nextAfter null karena tidak ada chunk berikutnya', async () => {
      const only = await pullChunk('vendors', 0, 1, ALL_TEST_SCOPE)

      expect(only.rows).toHaveLength(1)
      expect(only.nextAfter).toBeNull()
    })

    it('keyset tetap membatasi PO menurut lokasi', async () => {
      const result = await pullChunk(
        'purchases',
        0,
        10,
        { locationIds: [FIXTURE.location.L1] },
        getDb(),
        '1',
      )

      expect(result.rows.map((row) => row.purchaseId)).toEqual([FIXTURE.purchase.CHECKED])
      expect(result.total).toBe(0)
    })

    it('pullForDevice meneruskan after dari permintaan', async () => {
      await insertItems(3)
      const credentials = [
        {
          userId: FIXTURE.user.ACTIVE,
          loginId: CREDENTIALS.ACTIVE.loginId,
          fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
        },
      ]

      const result = await pullForDevice({
        kind: 'items',
        offset: 0,
        limit: 2,
        after: '4000002',
        credentials,
      })

      expect(ids(result.rows)).toEqual(['7000001', '7000002'])
      expect(result.nextAfter).toBe('7000002')
    })

    it('skema permintaan menolak after yang bukan angka', () => {
      const base = { kind: 'items', offset: 0, limit: 10 }
      expect(pullInputSchema.safeParse({ ...base, after: 'abc' }).success).toBe(false)
      expect(pullInputSchema.safeParse({ ...base, after: '12 OR 1=1' }).success).toBe(false)
      expect(pullInputSchema.safeParse({ ...base, after: '123' }).success).toBe(true)
      expect(pullInputSchema.safeParse(base).success).toBe(true)
    })
  })
})
