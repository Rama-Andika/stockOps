import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb, withNamedLock } from '~/server/db/client'
import { syncTransferPush } from '~/server/services/transfer-sync-service'
import { pullChunk } from '~/server/services/pull-service'
import { computeFingerprint } from '~/server/crypto/credentials'
import {
  transferSessionInputSchema,
  type TransferPushInput,
  type TransferSessionInput,
} from '~/core/contracts/schemas'
import {
  CREDENTIALS,
  FIXTURE,
  TRANSFER,
  countRows,
  grantLocations,
  queryRows,
  seedAll,
  seedTransfer,
} from './helpers'

const NOW = () => new Date('2025-10-26T00:00:00')
const { I1, I2 } = FIXTURE.item

/** A finalized session that counted `scanned` of each item against the seeded document. */
function session(
  scanned: Record<string, number> = { [I1]: 10, [I2]: 5 },
  overrides: Partial<TransferSessionInput> = {},
): TransferSessionInput {
  return {
    sessionId: 'aaaaaaaa-2222-4333-8444-555555555555',
    deviceId: 'device-test-1',
    userId: FIXTURE.user.ACTIVE,
    transferId: TRANSFER.id,
    receiveDate: '2025-10-25 17:00:00',
    finalizedAt: '2025-10-25T09:00:00.000Z',
    note: '',
    expected: TRANSFER.items.map((item) => ({ itemMasterId: item.itemMasterId, qty: item.qty })),
    lines: Object.entries(scanned).map(([itemMasterId, qty], index) => ({
      clientLineId: `line-${index}`,
      itemMasterId,
      qty,
    })),
    ...overrides,
  }
}

function pushInput(...sessions: TransferSessionInput[]): TransferPushInput {
  return {
    deviceId: 'device-test-1',
    sessions,
    credentials: [
      {
        userId: FIXTURE.user.ACTIVE,
        loginId: CREDENTIALS.ACTIVE.loginId,
        fingerprint: computeFingerprint(CREDENTIALS.ACTIVE.password),
      },
    ],
  }
}

async function push(input: TransferSessionInput) {
  const result = await syncTransferPush(pushInput(input), { now: NOW })
  return result.results[0]!
}

type StockRow = Record<
  'location_id' | 'item_master_id' | 'no_faktur' | 'qty' | 'in_out',
  string
> & {
  type: string
}

/** What the ERP shows as the history of transfer documents. */
async function history() {
  const rows = await queryRows<Record<string, unknown>>(sql`
    SELECT type, user_id, ref_id, description FROM document_history ORDER BY description
  `)
  return rows.map((row) => ({
    type: Number(row.type),
    userId: String(row.user_id),
    refId: String(row.ref_id),
    description: String(row.description),
  }))
}

/** Net stock per location for one item, over all rows. */
async function stockAt(locationId: string, itemMasterId: string): Promise<number> {
  const rows = await queryRows<{ net: string | null }>(sql`
    SELECT SUM(qty * in_out) AS net FROM pos_stock
    WHERE location_id = ${BigInt(locationId)} AND item_master_id = ${BigInt(itemMasterId)}
  `)
  return Number(rows[0]?.net ?? 0)
}

async function original() {
  const rows = await queryRows<Record<string, string>>(sql`
    SELECT status, approval_1, approval_1_date, date, note
    FROM pos_transfer WHERE transfer_id = ${BigInt(TRANSFER.id)}
  `)
  return rows[0]!
}

beforeEach(async () => {
  await seedAll()
  await seedTransfer({ note: 'titipan' })
})

afterAll(async () => {
  await closeDb()
})

describe('terima transfer: qty pas', () => {
  it('menyetujui dokumen asli dan memindahkan stok dari transit ke tujuan', async () => {
    const result = await push(session())

    expect(result).toMatchObject({
      status: 'SYNCED',
      code: 'OK',
      number: TRANSFER.number,
      receiveId: TRANSFER.id,
      overReceive: false,
      excessTotal: 0,
    })
    expect(result.lines[0]?.purchaseItemId).toBe(`${TRANSFER.id}:${I1}`)

    const header = await original()
    expect(header.status).toBe('APPROVED')
    expect(header.approval_1).toBe(FIXTURE.user.ACTIVE)
    expect(header.note).toContain('titipan\nPDT|RCV;SESS=aaaaaaaa-2222')
    expect(await countRows('pos_transfer')).toBe(1)

    const items = await queryRows<{ qty: string; qty_approve: string }>(
      sql`SELECT qty, qty_approve FROM pos_transfer_item ORDER BY transfer_item_id`,
    )
    expect(items.map((row) => [Number(row.qty), Number(row.qty_approve)])).toEqual([
      [10, 10],
      [5, 5],
    ])

    expect(await countRows('pos_stock')).toBe(8)
    expect(await stockAt(FIXTURE.location.L1, I1)).toBe(-10)
    expect(await stockAt(TRANSFER.transitLocation, I1)).toBe(0)
    expect(await stockAt(FIXTURE.location.L2, I1)).toBe(10)
  })

  it('kirim ulang sesi yang sama dijawab replay tanpa tulisan baru', async () => {
    await push(session())
    const again = await push(session())

    expect(again).toMatchObject({ status: 'SYNCED', code: 'IDEMPOTENT_REPLAY' })
    expect(await countRows('pos_stock')).toBe(8)
  })

  it('dokumen lama tanpa kolom tetap dikenali setelah ERP membuang ";"', async () => {
    await push(session())
    await getDb().execute(
      sql`UPDATE pos_transfer SET note = REPLACE(note, ';', ''), pdt_session_id = NULL`,
    )
    await getDb().execute(sql`DELETE FROM document_history`)

    const again = await push(session())

    expect(again).toMatchObject({ status: 'SYNCED', code: 'IDEMPOTENT_REPLAY' })
    expect(await countRows('pos_stock')).toBe(8)
  })

  it('tanpa selisih tidak menunggu kunci penomoran', async () => {
    const result = await withNamedLock('stockops:trfdoc', () => push(session()))

    expect(result).toMatchObject({ status: 'SYNCED', code: 'OK' })
  })

  it('kirim ulang dikenali walau admin mengganti isi catatan', async () => {
    await push(session())
    await getDb().execute(sql`UPDATE pos_transfer SET note = 'diubah admin'`)

    expect((await push(session())).code).toBe('IDEMPOTENT_REPLAY')
    expect(await countRows('pos_stock')).toBe(8)
  })

  it('dokumen yang dibatalkan admin tidak dijawab berhasil', async () => {
    await push(session())
    await getDb().execute(sql`UPDATE pos_transfer SET status = 'CANCELED'`)

    expect((await push(session())).code).toBe('DOCUMENT_CANCELED')
  })

  it('dokumen yang dihapus admin dijawab dihapus, bukan tidak ditemukan', async () => {
    await push(session())
    await getDb().execute(sql`DELETE FROM pos_transfer`)

    expect((await push(session())).code).toBe('DOCUMENT_DELETED')
  })

  it('tidak ada barang diterima: seluruh dokumen dikembalikan', async () => {
    const nothing = session({}, { nothingReceived: true, note: 'truk kosong' })

    expect((await push(nothing)).status).toBe('SYNCED')
    const [child] = await childDocuments()
    expect(child?.note).toContain('PDT|RET;')
    expect(await stockAt(FIXTURE.location.L2, I1)).toBe(0)
    expect(await stockAt(TRANSFER.transitLocation, I1)).toBe(10)
  })

  it('daftar kosong tanpa penanda atau tanpa alasan ditolak skema', () => {
    const parse = (overrides: Partial<TransferSessionInput>) =>
      transferSessionInputSchema.safeParse(session({}, overrides)).success

    expect(parse({})).toBe(false)
    expect(parse({ nothingReceived: true, note: '  ' })).toBe(false)
    expect(parse({ nothingReceived: true, note: 'truk kosong' })).toBe(true)
    expect(
      transferSessionInputSchema.safeParse(session(undefined, { nothingReceived: true, note: 'x' }))
        .success,
    ).toBe(false)
  })

  it('mencatat riwayat dokumen satu kali, juga bila sesi dikirim ulang', async () => {
    await push(session())
    await push(session())

    expect(await history()).toEqual([
      {
        type: 0,
        userId: FIXTURE.user.ACTIVE,
        refId: TRANSFER.id,
        description: `Transfer document ${TRANSFER.number} received from PDT device device-test-1.`,
      },
    ])
  })

  it('sesi lain atas dokumen yang sama ditolak permanen', async () => {
    await push(session())
    const other = await push(
      session(undefined, { sessionId: 'bbbbbbbb-2222-4333-8444-555555555555' }),
    )

    expect(other).toMatchObject({ status: 'FAILED', code: 'TRANSFER_CLOSED' })
    expect(await countRows('pos_stock')).toBe(8)
  })

  it('dua push bersamaan hanya menulis sekali', async () => {
    const results = await Promise.all([push(session()), push(session())])

    expect(results.map((result) => result.code).sort()).toEqual(['IDEMPOTENT_REPLAY', 'OK'])
    expect(await countRows('pos_stock')).toBe(8)
  })
})

async function childDocuments() {
  return queryRows<Record<string, string>>(sql`
    SELECT transfer_id, status, from_location_id, to_location_id, number, note, approval_1, approval_3
    FROM pos_transfer WHERE transfer_id <> ${BigInt(TRANSFER.id)} ORDER BY number
  `)
}

async function itemsOf(transferId: string) {
  const rows = await queryRows<Record<string, string>>(sql`
    SELECT item_master_id, qty, amount, qty_approve, qty_checked
    FROM pos_transfer_item WHERE transfer_id = ${BigInt(transferId)} ORDER BY item_master_id
  `)
  return rows.map((row) => ({
    item: row.item_master_id,
    qty: Number(row.qty),
    amount: Number(row.amount),
    approve: Number(row.qty_approve),
    checked: Number(row.qty_checked),
  }))
}

describe('terima transfer: selisih', () => {
  it('kurang: dokumen asli tetap, dibuat retur IN TRANSIT ke pengirim', async () => {
    const result = await push(session({ [I1]: 8, [I2]: 5 }, { note: 'kardus sobek' }))

    expect(result).toMatchObject({ status: 'SYNCED', code: 'OK', overReceive: false })
    expect(result.message).toContain('retur 12710250001')

    const [child, ...rest] = await childDocuments()
    expect(rest).toHaveLength(0)
    expect(child).toMatchObject({
      status: 'IN TRANSIT',
      from_location_id: FIXTURE.location.L2,
      to_location_id: FIXTURE.location.L1,
      number: '12710250001',
      approval_1: '0',
      approval_3: FIXTURE.user.ACTIVE,
    })
    expect(child!.note).toContain(`;REF=${TRANSFER.number}`)
    expect(child!.note).toContain('kardus sobek')
    expect(await itemsOf(child!.transfer_id!)).toEqual([
      { item: I1, qty: 2, amount: 5600, approve: 0, checked: 2 },
    ])

    const originalItems = await itemsOf(TRANSFER.id)
    expect(originalItems.map((row) => [row.qty, row.approve])).toEqual([
      [10, 8],
      [5, 5],
    ])
    expect(await stockAt(FIXTURE.location.L1, I1)).toBe(-10)
    expect(await stockAt(FIXTURE.location.L2, I1)).toBe(8)
    expect(await stockAt(TRANSFER.transitLocation, I1)).toBe(2)
  })

  it('retur diurus di ERP: tidak diunduh PDT pengirim, dan ditolak bila tetap dikirim', async () => {
    await push(session({ [I1]: 8, [I2]: 5 }))
    const [child] = await childDocuments()
    const atSender = { locationIds: [FIXTURE.location.L1] }

    expect((await pullChunk('transfers', 0, 100, atSender)).rows).toHaveLength(0)
    expect((await pullChunk('transferItems', 0, 100, atSender)).rows).toHaveLength(0)
    // The column alone keeps it out, whatever the admin does to the note.
    await getDb().execute(
      sql`UPDATE pos_transfer SET note = 'diubah admin' WHERE pdt_doc_type = 'RET'`,
    )
    expect((await pullChunk('transfers', 0, 100, atSender)).rows).toHaveLength(0)

    await grantLocations(FIXTURE.user.ACTIVE, [FIXTURE.location.L1])
    const result = await push(
      session(
        { [I1]: 1 },
        {
          sessionId: 'bbbbbbbb-2222-4333-8444-555555555555',
          transferId: child!.transfer_id!,
          expected: [{ itemMasterId: I1, qty: 2 }],
        },
      ),
    )

    expect(result.code).toBe('TRANSFER_CLOSED')
    expect(await childDocuments()).toHaveLength(1)
  })

  it('catatan dengan karakter di luar latin1 tidak menggagalkan penerimaan', async () => {
    const result = await push(session({ [I1]: 8, [I2]: 5 }, { note: 'sobek \u{1F4E6}' }))

    expect(result.status).toBe('SYNCED')
    expect((await childDocuments())[0]!.note).toContain('sobek ?')
  })

  it('barang yang sama sekali tidak discan masuk retur penuh', async () => {
    await push(session({ [I1]: 10 }))

    const [child] = await childDocuments()
    expect((await itemsOf(child!.transfer_id!)).map((row) => [row.item, row.qty])).toEqual([
      [I2, 5],
    ])
  })

  it('lebih: dibuat dokumen tambahan APPROVED searah, empat baris stok', async () => {
    const result = await push(session({ [I1]: 12, [I2]: 5 }))

    expect(result).toMatchObject({ status: 'SYNCED', overReceive: true, excessTotal: 2 })
    const [child] = await childDocuments()
    expect(child).toMatchObject({
      status: 'APPROVED',
      from_location_id: FIXTURE.location.L1,
      to_location_id: FIXTURE.location.L2,
      number: '28110250010',
      approval_1: FIXTURE.user.ACTIVE,
    })
    expect(await itemsOf(child!.transfer_id!)).toEqual([
      { item: I1, qty: 2, amount: 5600, approve: 2, checked: 2 },
    ])
    // 4 rows from the ERP's send, 4 from the receipt, 4 from the extra document.
    expect(await countRows('pos_stock')).toBe(12)
    expect(await stockAt(FIXTURE.location.L1, I1)).toBe(-12)
    expect(await stockAt(FIXTURE.location.L2, I1)).toBe(12)
    expect(await stockAt(TRANSFER.transitLocation, I1)).toBe(0)
  })

  it('kurang dan lebih sekaligus membuat dua dokumen', async () => {
    await push(session({ [I1]: 8, [I2]: 6 }))

    expect((await childDocuments()).map((row) => row.status)).toEqual(['IN TRANSIT', 'APPROVED'])
  })

  it('tiap dokumen selisih punya riwayat sendiri', async () => {
    await push(session({ [I1]: 8, [I2]: 6 }))

    const children = await childDocuments()
    const rows = await history()
    expect(rows).toHaveLength(3)
    for (const child of children) {
      expect(rows).toContainEqual(
        expect.objectContaining({
          refId: String(child.transfer_id),
          description: `New transfer document ${child.number} created from PDT device device-test-1.`,
        }),
      )
    }
  })

  it('kirim ulang setelah selisih tidak membuat dokumen lagi', async () => {
    await push(session({ [I1]: 8, [I2]: 6 }))
    const again = await push(session({ [I1]: 8, [I2]: 6 }))

    expect(again).toMatchObject({ code: 'IDEMPOTENT_REPLAY', excessTotal: 1 })
    expect(await countRows('pos_transfer')).toBe(3)
  })

  it('lokasi tanpa kode: ditahan tanpa tulisan', async () => {
    await getDb().execute(
      sql`UPDATE pos_location SET code = NULL WHERE location_id = ${BigInt(FIXTURE.location.L2)}`,
    )

    expect((await push(session({ [I1]: 8, [I2]: 5 }))).code).toBe('TRANSFER_BLOCKED')
    expect((await original()).status).toBe('IN TRANSIT')
    expect(await countRows('pos_stock')).toBe(4)
  })

  it('nomor yang selalu bentrok membatalkan SEMUA tulisan', async () => {
    // A foreign row holding the next number under another prefix: every retry collides again.
    await getDb().execute(sql`
      INSERT INTO pos_transfer (transfer_id, status, number, prefix_number, counter)
      VALUES (77, 'CANCELED', '12710250001', 'X', 1)
    `)

    const result = await push(session({ [I1]: 8, [I2]: 5 }))

    expect(result).toMatchObject({ status: 'FAILED', code: 'SERVER_ERROR' })
    expect((await original()).status).toBe('IN TRANSIT')
    expect(await countRows('pos_stock')).toBe(4)
    expect(await countRows('pos_transfer')).toBe(2)
    expect(await countRows('document_history')).toBe(0)
  })
})

describe('terima transfer: penolakan tanpa tulisan', () => {
  async function expectUntouched() {
    expect((await original()).status).toBe('IN TRANSIT')
    expect(await countRows('document_history')).toBe(0)
    expect(await countRows('pos_stock')).toBe(4)
  }

  it('dokumen tidak ada', async () => {
    const result = await push(session(undefined, { transferId: '999' }))
    expect(result.code).toBe('TRANSFER_NOT_FOUND')
  })

  it('dokumen sudah ditutup dan akses dicabut: ditolak permanen', async () => {
    await getDb().execute(sql`UPDATE pos_transfer SET status = 'CANCELED'`)
    await grantLocations(FIXTURE.user.ACTIVE, [])

    expect((await push(session())).code).toBe('TRANSFER_CLOSED')
  })

  it('user tanpa akses ke lokasi tujuan', async () => {
    await grantLocations(FIXTURE.user.ACTIVE, [FIXTURE.location.L1])
    expect((await push(session())).code).toBe('LOCATION_FORBIDDEN')
    await expectUntouched()
  })

  it('isi dokumen berubah sejak operator mengonfirmasi', async () => {
    await getDb().execute(sql`UPDATE pos_transfer_item SET qty = 11 WHERE qty = 10`)
    expect((await push(session())).code).toBe('TRANSFER_CHANGED')
    await expectUntouched()
  })

  it('barang yang tidak ada di dokumen', async () => {
    const result = await push(session({ [I1]: 10, [FIXTURE.item.I3_INACTIVE]: 1 }))
    expect(result.code).toBe('TRANSFER_CHANGED')
    await expectUntouched()
  })

  it('stok transit tidak lengkap', async () => {
    await getDb().execute(sql`DELETE FROM pos_stock WHERE in_out = 1`)
    expect((await push(session())).code).toBe('TRANSFER_BLOCKED')
    expect((await original()).status).toBe('IN TRANSIT')
    expect(await countRows('pos_stock')).toBe(2)
  })
})
