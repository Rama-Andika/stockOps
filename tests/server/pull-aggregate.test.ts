import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '~/server/db/client'
import { invalidateCache } from '~/server/db/cache'
import { getReceivedAggregate, pullChunk } from '~/server/services/pull-service'
import { ALL_TEST_SCOPE, FIXTURE, seedAll } from './helpers'

/** A receipt line written by the admin system: its id is in the admin range, not the PDT range. */
async function insertReceiptLine(
  receiveItemId: string,
  purchaseItemId: string,
  itemMasterId: string,
  qty: number,
) {
  await getDb().execute(sql`
    INSERT INTO pos_receive_item
      (receive_item_id, receive_id, purchase_item_id, item_master_id, qty, uom_id, uom_purchase_id, qty_purchase, conv_unit)
    VALUES
      (${receiveItemId}, 1441151880758558720, ${purchaseItemId}, ${itemMasterId}, ${qty}, ${FIXTURE.uom.PCS}, ${FIXTURE.uom.KARTON}, ${qty * 12}, 12)
  `)
}

describe('pull-service: the received aggregate', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  it('sums the receipt lines of the lines of a CHECKED PO', async () => {
    await insertReceiptLine('1441151880758558721', FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 4)
    await insertReceiptLine('1441151880758558722', FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 1.5)
    await insertReceiptLine('1441151880758558723', FIXTURE.purchaseItem.PI2, FIXTURE.item.I2, 2)
    invalidateCache()

    const aggregate = await getReceivedAggregate()

    expect(Number(aggregate.get(FIXTURE.purchaseItem.PI1))).toBe(5.5)
    expect(Number(aggregate.get(FIXTURE.purchaseItem.PI2))).toBe(2)
  })

  it('leaves out the lines of POs that a download never sends', async () => {
    // PI_DRAFT belongs to a DRAFT PO; PI1 to a CHECKED one.
    await insertReceiptLine(
      '1441151880758558721',
      FIXTURE.purchaseItem.PI_DRAFT,
      FIXTURE.item.I1,
      3,
    )
    await insertReceiptLine('1441151880758558722', FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 4)
    invalidateCache()

    const aggregate = await getReceivedAggregate()

    expect(aggregate.has(FIXTURE.purchaseItem.PI_DRAFT)).toBe(false)
    expect(Number(aggregate.get(FIXTURE.purchaseItem.PI1))).toBe(4)
  })

  it('leaves out a PO once it is no longer CHECKED', async () => {
    await insertReceiptLine('1441151880758558721', FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 4)
    await getDb().execute(
      sql`UPDATE pos_purchase SET status = 'CLOSED' WHERE purchase_id = ${FIXTURE.purchase.CHECKED}`,
    )
    invalidateCache()

    expect((await getReceivedAggregate()).size).toBe(0)
  })

  it('leaves out the lines of a cancelled receipt', async () => {
    await getDb().execute(sql`
      INSERT INTO pos_receive (receive_id, status) VALUES (1441151880758558720, 'CANCELED')
    `)
    await insertReceiptLine('1441151880758558721', FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 4)
    invalidateCache()

    expect((await getReceivedAggregate()).size).toBe(0)
  })

  it('ignores receipt lines that point at no PO line (purchase_item_id 0)', async () => {
    await insertReceiptLine('1441151880758558721', '0', FIXTURE.item.I1, 9)
    invalidateCache()

    expect((await getReceivedAggregate()).size).toBe(0)
  })

  // Documents the assumption in the doc comment of getReceivedAggregate: a receipt line is
  // matched by its PO line AND its item has to be the item of some line of a CHECKED PO. A
  // receipt line that points at a PO line with an item of no open PO line is NOT counted. The
  // owner checks on the real data that no receipt line points at a PO line with another item.
  it('does not count a receipt line whose item belongs to no line of a CHECKED PO', async () => {
    const unknownItem = '4000099'
    await insertReceiptLine('1441151880758558721', FIXTURE.purchaseItem.PI1, unknownItem, 8)
    invalidateCache()

    expect((await getReceivedAggregate()).has(FIXTURE.purchaseItem.PI1)).toBe(false)
  })

  it('still gives a download the received qty of its lines, and 0.00 for a line with no receipt', async () => {
    await insertReceiptLine('1441151880758558721', FIXTURE.purchaseItem.PI1, FIXTURE.item.I1, 4)
    invalidateCache()

    const result = await pullChunk('purchaseItems', 0, 100, ALL_TEST_SCOPE)
    const byId = new Map(result.rows.map((row) => [row.purchaseItemId, row.receivedQty]))

    expect(Number(byId.get(FIXTURE.purchaseItem.PI1))).toBe(4)
    expect(byId.get(FIXTURE.purchaseItem.PI2)).toBe('0.00')
  })

  it('menjalankan satu query agregat walau 20 pemanggil datang bersamaan', async () => {
    invalidateCache()
    const db = getDb()
    let executes = 0
    // The aggregate runs through `db.execute`; a proxy counts those calls and changes nothing else.
    const counting = new Proxy(db, {
      get(target, prop) {
        if (prop === 'execute') {
          return (...args: unknown[]) => {
            executes += 1
            return (target.execute as (...a: unknown[]) => unknown)(...args)
          }
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[prop]
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value
      },
    }) as typeof db

    await Promise.all(Array.from({ length: 20 }, () => getReceivedAggregate(counting)))

    expect(executes).toBe(1)
  })
})
