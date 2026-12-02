import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository } from '~/data/local-repo'
import {
  createCockpitActions,
  type CockpitActionDeps,
  type LastAddition,
} from '~/features/receiving/cockpit/cockpit-actions'
import type { ScanHeroState } from '~/features/receiving/cockpit/scan-hero'

const mocks = vi.hoisted(() => ({ playFeedback: vi.fn(), toast: vi.fn() }))
vi.mock('~/platform/feedback', () => ({ playFeedback: mocks.playFeedback }))
vi.mock('~/platform/toast', () => ({ toast: mocks.toast }))

let db: StockOpsDb
let repo: LocalRepository
let sessionId: string

const heroes: ScanHeroState[] = []
let lastAddition: { current: LastAddition | null }
let queue: { current: Promise<void> }
const setQty = vi.fn()
const setQtyTouched = vi.fn()
const setPickerOpen = vi.fn()
const navigate = vi.fn()

function actions() {
  const deps: CockpitActionDeps = {
    repo,
    navigate: navigate as unknown as CockpitActionDeps['navigate'],
    sessionId,
    purchaseId: 'P1',
    currentUserId: 'U1',
    unitMap: new Map([
      ['U-KRT', 'KRT'],
      ['U-PCS', 'PCS'],
    ]),
    scanRef: { current: null },
    lastScanRef: lastAddition,
    scanQueueRef: queue,
    setHeroState: (state) => heroes.push(state),
    setQty,
    setQtyTouched,
    setPickerOpen,
  }
  return createCockpitActions(deps)
}

beforeEach(async () => {
  db = new StockOpsDb(`stockops_cockpit_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
  heroes.length = 0
  lastAddition = { current: null }
  queue = { current: Promise.resolve() }
  vi.clearAllMocks()

  await repo.upsertUnits([
    { uomId: 'U-PCS', unit: 'PCS' },
    { uomId: 'U-KRT', unit: 'KARTON' },
  ])
  await repo.upsertVendors([{ vendorId: 'V1', code: '101', name: 'Vendor A', dueDate: '30' }])
  const item = (id: string, barcode: string, name: string) => ({
    itemMasterId: id,
    code: `C-${id}`,
    barcode,
    barcode2: null,
    barcode3: null,
    name,
    uomStockId: 'U-PCS',
    uomPurchaseId: 'U-KRT',
  })
  await repo.upsertItems([
    item('I1', '22001771', 'Item 1'),
    item('I2', '22001773', 'Item 2'),
    item('I3', '99999999', 'Item 3 (tidak di PO)'),
  ])
  await repo.upsertVendorItems([
    {
      vendorItemId: 'VI1',
      vendorId: 'V1',
      itemMasterId: 'I1',
      uomPurchase: 'U-KRT',
      convQty: '12',
    },
  ])
  await repo.upsertPurchases([
    {
      purchaseId: 'P1',
      number: 'PO10250001',
      status: 'CHECKED',
      vendorId: 'V1',
      vendorName: 'Vendor A',
      locationId: '101',
      userId: 'U1',
      companyId: '0',
      purchDate: '2025-10-25 00:00:00',
      totalAmount: '100',
    },
  ])
  await repo.setUserLocations('U1', ['101'])
  await repo.upsertPurchaseItems([
    // ordered 10, 4 already received: a scan of 2 stays below the order, a scan of 7 goes over it
    {
      purchaseItemId: 'PI1',
      purchaseId: 'P1',
      itemMasterId: 'I1',
      qty: '10',
      uomId: 'U-KRT',
      receivedQty: '4',
    },
    {
      purchaseItemId: 'PI2',
      purchaseId: 'P1',
      itemMasterId: 'I2',
      qty: '5',
      uomId: 'U-KRT',
      receivedQty: '0',
    },
  ])
  const session = await repo.createSession({ purchaseId: 'P1', userId: 'U1', deviceId: 'D1' })
  sessionId = session.sessionId
})

afterEach(async () => {
  await db.delete()
})

describe('aksi kokpit', () => {
  it('scan barang dikenal menambah baris, menampilkan kartu OK, dan mengosongkan qty', async () => {
    actions().enqueueScan('22001771', '2')
    await queue.current

    const lines = await repo.sessionItems(sessionId)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.qty).toBe(2)
    expect(heroes.at(-1)).toMatchObject({ kind: 'OK', addedQty: 2, itemTotal: 6 })
    expect(lastAddition.current).toMatchObject({ addedQty: 2, clearPickedOnUndo: false })
    expect(setQty).toHaveBeenCalledWith('1')
    expect(setQtyTouched).toHaveBeenCalledWith(false)
    expect(mocks.playFeedback).toHaveBeenCalledWith('success')
  })

  it('scan yang melewati qty pesanan menampilkan kartu OVER dengan nada over', async () => {
    actions().enqueueScan('22001771', '7')
    await queue.current

    expect(heroes.at(-1)).toMatchObject({ kind: 'OVER', ordered: 10, newTotal: 11, excess: 1 })
    expect(mocks.playFeedback).toHaveBeenCalledWith('over')
  })

  it('barcode tidak dikenal: kartu NOT_FOUND, nada danger, dan tidak ada yang bisa di-undo', async () => {
    actions().enqueueScan('00000000', '1')
    await queue.current

    expect(heroes.at(-1)).toEqual({ kind: 'NOT_FOUND', scannedCode: '00000000' })
    expect(mocks.playFeedback).toHaveBeenCalledWith('danger')
    expect(lastAddition.current).toBeNull()
    expect(await repo.sessionItems(sessionId)).toHaveLength(0)
  })

  it('barang yang bukan bagian PO: kartu NOT_IN_PO dengan nada warn', async () => {
    actions().enqueueScan('99999999', '1')
    await queue.current

    expect(heroes.at(-1)).toMatchObject({
      kind: 'NOT_IN_PO',
      itemName: 'Item 3 (tidak di PO)',
      otherPurchase: null,
      otherCount: 0,
    })
    expect(mocks.playFeedback).toHaveBeenCalledWith('warn')
  })

  it('dua scan berturutan tanpa menunggu disimpan satu per satu, sesuai urutan', async () => {
    const a = actions()
    a.enqueueScan('22001771', '2')
    a.enqueueScan('22001771', '3')
    await queue.current

    const lines = await repo.sessionItems(sessionId)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.qty).toBe(5)
    expect(heroes).toHaveLength(2)
    expect(heroes[0]).toMatchObject({ addedQty: 2 })
    expect(heroes[1]).toMatchObject({ addedQty: 3 })
  })

  it('undo mengurangi persis qty penambahan terakhir dan menghapus baris bila habis', async () => {
    const a = actions()
    a.enqueueScan('22001771', '2')
    a.enqueueScan('22001771', '3')
    await queue.current

    await a.handleUndo()
    expect((await repo.sessionItems(sessionId))[0]?.qty).toBe(2)
    expect(lastAddition.current).toBeNull()
    expect(heroes.at(-1)).toEqual({ kind: 'IDLE' })

    // Nothing left to undo: a second undo does nothing.
    await a.handleUndo()
    expect((await repo.sessionItems(sessionId))[0]?.qty).toBe(2)
  })

  it('undo atas satu-satunya penambahan menghapus barisnya', async () => {
    const a = actions()
    a.enqueueScan('22001771', '2')
    await queue.current

    await a.handleUndo()

    expect(await repo.sessionItems(sessionId)).toHaveLength(0)
  })

  it('pilih dari daftar PO menutup picker, menandai baris manual, dan undo menurunkan bendera hanya bila pilihan itu yang menaikkannya', async () => {
    const a = actions()
    a.handlePick('PI1', 2)
    await queue.current

    expect(setPickerOpen).toHaveBeenCalledWith(false)
    expect((await repo.findSessionLine(sessionId, 'PI1'))?.pickedManually).toBe(true)
    expect(lastAddition.current).toMatchObject({ addedQty: 2, clearPickedOnUndo: true })

    // A scan of the same item merges into the line and must never lower the flag on undo.
    a.enqueueScan('22001771', '1')
    await queue.current
    expect(lastAddition.current).toMatchObject({ addedQty: 1, clearPickedOnUndo: false })
    await a.handleUndo()
    const line = await repo.findSessionLine(sessionId, 'PI1')
    expect(line?.qty).toBe(2)
    expect(line?.pickedManually).toBe(true)
  })

  it('openPurchase masuk ke sesi berjalan milik sendiri untuk PO itu, bila tidak ada ke detail PO', async () => {
    const a = actions()

    await a.openPurchase('P1')
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/sessions/$sessionId',
      params: { sessionId },
    })

    await a.openPurchase('P-LAIN')
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/pos/$purchaseId',
      params: { purchaseId: 'P-LAIN' },
    })
  })
})
