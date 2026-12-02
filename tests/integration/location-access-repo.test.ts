import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StockOpsDb } from '~/data/local-db'
import { LocalRepository } from '~/data/local-repo'
import {
  PURCHASE_COVERAGE_META_KEY,
  PURCHASES_PULLED_AT_META_KEY,
  PURCHASES_STALE_META_KEY,
} from '~/core/contracts/constants'
import { expiryFrom } from '~/features/auth/offline-auth'

const LOC_1 = '5044048676177565078'
const LOC_2 = '6660031'

let db: StockOpsDb
let repo: LocalRepository

beforeEach(async () => {
  db = new StockOpsDb(`stockops_access_${Math.random().toString(36).slice(2)}`)
  repo = new LocalRepository(db)
  await repo.upsertPurchases([
    {
      purchaseId: 'P1',
      number: 'PO-001',
      status: 'CHECKED',
      vendorId: 'V1',
      vendorName: 'Vendor A',
      locationId: LOC_1,
      userId: 'U1',
      companyId: '0',
      purchDate: '2025-10-25 00:00:00',
      totalAmount: '100',
    },
    {
      purchaseId: 'P2',
      number: 'PO-002',
      status: 'CHECKED',
      vendorId: 'V1',
      vendorName: 'Vendor A',
      locationId: LOC_2,
      userId: 'U2',
      companyId: '0',
      purchDate: '2025-10-26 00:00:00',
      totalAmount: '200',
    },
  ])
})

afterEach(async () => {
  await db.delete()
})

describe('LocalRepository: location access', () => {
  it('setUserLocations mengganti daftar lama serta membuang duplikat dan nilai tidak valid', async () => {
    await repo.setUserLocations('U1', [LOC_1, LOC_2])
    expect([...(await repo.getUserLocationIds('U1'))].sort()).toEqual([LOC_1, LOC_2].sort())

    await repo.setUserLocations('U1', [LOC_2, LOC_2, '0', ''])
    expect([...(await repo.getUserLocationIds('U1'))]).toEqual([LOC_2])
  })

  it('getUserLocationIds mengembalikan set kosong untuk null atau user tanpa akses', async () => {
    expect((await repo.getUserLocationIds(null)).size).toBe(0)
    expect((await repo.getUserLocationIds('U-UNKNOWN')).size).toBe(0)
  })

  it('listAllUserLocationIds menggabungkan lokasi semua user terurut numerik', async () => {
    await repo.setUserLocations('U1', [LOC_1])
    await repo.setUserLocations('U2', [LOC_2, LOC_1])
    expect(await repo.listAllUserLocationIds()).toEqual([LOC_2, LOC_1])
  })

  it('canAccessPurchase memeriksa lokasi PO dan menganggap PO yang tidak ada di perangkat tetap boleh', async () => {
    await repo.setUserLocations('U1', [LOC_1])
    expect(await repo.canAccessPurchase('U1', 'P1')).toBe(true)
    expect(await repo.canAccessPurchase('U1', 'P2')).toBe(false)
    expect(await repo.canAccessPurchase('U-NONE', 'P-MISSING')).toBe(true)
  })

  it('canAccessPurchase tidak mengunci user yang daftar lokasinya belum pernah diunduh', async () => {
    // Right after an app update the device has no list for anybody. That must read as "unknown",
    // not as "access taken away": the operator is in the middle of a delivery.
    expect(await repo.hasLearnedUserLocations('U-NEW')).toBe(false)
    expect(await repo.canAccessPurchase('U-NEW', 'P1')).toBe(true)
    expect(await repo.canAccessPurchase(null, 'P1')).toBe(true)
  })

  it('canAccessPurchase menolak user yang server-nya memberi daftar kosong', async () => {
    await repo.setUserLocations('U1', [])
    expect(await repo.hasLearnedUserLocations('U1')).toBe(true)
    expect(await repo.canAccessPurchase('U1', 'P1')).toBe(false)
  })

  it('hasLearnedUserLocations menyala setelah setUserLocations walau daftarnya kosong', async () => {
    expect(await repo.hasLearnedUserLocations('U1')).toBe(false)
    expect(await repo.hasLearnedUserLocations(null)).toBe(false)
    await repo.setUserLocations('U1', [])
    expect(await repo.hasLearnedUserLocations('U1')).toBe(true)
  })

  it('isPurchaseListFresh hanya benar bila baru ditarik, tidak stale, dan cakupan sesuai', async () => {
    const now = Date.parse('2026-01-01T00:10:00.000Z')
    expect(await repo.isPurchaseListFresh(60_000, now)).toBe(false)

    await repo.setUserLocations('U1', [LOC_1])
    await repo.recordPullCoverage()
    await repo.setMeta(PURCHASES_STALE_META_KEY, '0')
    await repo.setMeta(PURCHASES_PULLED_AT_META_KEY, '2026-01-01T00:09:30.000Z')
    expect(await repo.isPurchaseListFresh(60_000, now)).toBe(true)

    // Too old.
    expect(await repo.isPurchaseListFresh(10_000, now)).toBe(false)
    // A refresh is still waiting to be retried.
    await repo.setMeta(PURCHASES_STALE_META_KEY, '1')
    expect(await repo.isPurchaseListFresh(60_000, now)).toBe(false)
    await repo.setMeta(PURCHASES_STALE_META_KEY, '0')
    // The users' locations changed since that download.
    await repo.setUserLocations('U1', [LOC_1, LOC_2])
    expect(await repo.isPurchaseListFresh(60_000, now)).toBe(false)
    // A clock that went backwards never counts as fresh.
    await repo.recordPullCoverage()
    expect(await repo.isPurchaseListFresh(60_000, Date.parse('2026-01-01T00:00:00.000Z'))).toBe(
      false,
    )
  })

  it('listSessionsVisibleTo menyaring sesi kolega menurut lokasi dan selalu menampilkan sesi sendiri', async () => {
    await repo.setUserLocations('U1', [LOC_1])
    const sOwnP1 = await repo.createSession({ purchaseId: 'P1', userId: 'U1', deviceId: 'D1' })
    const sOwnP2 = await repo.createSession({ purchaseId: 'P2', userId: 'U1', deviceId: 'D1' })
    const sColleagueP1 = await repo.createSession({
      purchaseId: 'P1',
      userId: 'U2',
      deviceId: 'D1',
    })
    const sColleagueP2 = await repo.createSession({
      purchaseId: 'P2',
      userId: 'U2',
      deviceId: 'D1',
    })

    const visibleIds = (await repo.listSessionsVisibleTo('U1')).map((s) => s.sessionId)
    expect(visibleIds).toContain(sOwnP1.sessionId)
    expect(visibleIds).toContain(sOwnP2.sessionId)
    expect(visibleIds).toContain(sColleagueP1.sessionId)
    expect(visibleIds).not.toContain(sColleagueP2.sessionId)
  })

  it('recordPullCoverage dan isPullCoverageCurrent mendeteksi perubahan cakupan lokasi', async () => {
    expect(await repo.isPullCoverageCurrent()).toBe(false)

    await repo.setUserLocations('U1', [LOC_1])
    await repo.recordPullCoverage()
    expect(await repo.isPullCoverageCurrent()).toBe(true)

    await repo.setUserLocations('U1', [LOC_1, LOC_2])
    expect(await repo.isPullCoverageCurrent()).toBe(false)

    await repo.setMeta(PURCHASE_COVERAGE_META_KEY, 'not-json{')
    expect(await repo.isPullCoverageCurrent()).toBe(false)
  })

  it('replaceLocations menggantikan seluruh tabel locations', async () => {
    await repo.replaceLocations([{ locationId: LOC_1, name: 'BALI MADOLAN' }])
    expect((await repo.listLocations()).map((r) => r.name)).toEqual(['BALI MADOLAN'])

    await repo.replaceLocations([{ locationId: LOC_2, name: 'CM TAMAN GRIYA' }])
    expect((await repo.listLocations()).map((r) => r.name)).toEqual(['CM TAMAN GRIYA'])
  })

  it('removeCredentialsForUsers menghapus userLocations user tersebut tanpa menyentuh user lain', async () => {
    const now = new Date('2026-01-01T00:00:00Z')
    await repo.saveCredential({
      key: 'D1:U1',
      deviceId: 'D1',
      userId: 'U1',
      loginId: 'u1',
      fullName: 'User 1',
      companyId: '0',
      salt: 's',
      passwordHash: 'h',
      iterations: 1000,
      fingerprint: 'f',
      lastOnlineLoginAt: now.toISOString(),
      expiresAt: expiryFrom(now, 7),
    })
    await repo.saveCredential({
      key: 'D1:U2',
      deviceId: 'D1',
      userId: 'U2',
      loginId: 'u2',
      fullName: 'User 2',
      companyId: '0',
      salt: 's',
      passwordHash: 'h',
      iterations: 1000,
      fingerprint: 'f',
      lastOnlineLoginAt: now.toISOString(),
      expiresAt: expiryFrom(now, 7),
    })
    await repo.setUserLocations('U1', [LOC_1])
    await repo.setUserLocations('U2', [LOC_2])

    expect(await repo.removeCredentialsForUsers(['U1'])).toBe(1)
    expect((await repo.getUserLocationIds('U1')).size).toBe(0)
    expect(await repo.hasLearnedUserLocations('U1')).toBe(false)
    expect([...(await repo.getUserLocationIds('U2'))]).toEqual([LOC_2])
    expect(await repo.hasLearnedUserLocations('U2')).toBe(true)
  })

  it('listPurchaseSummaries menyaring PO menurut lokasi user dan menjaga angka progres', async () => {
    await repo.upsertPurchaseItems([
      {
        purchaseItemId: 'PI1',
        purchaseId: 'P1',
        itemMasterId: 'I1',
        qty: '10',
        uomId: 'U1',
        receivedQty: '4',
      },
      {
        purchaseItemId: 'PI2',
        purchaseId: 'P2',
        itemMasterId: 'I1',
        qty: '5',
        uomId: 'U1',
        receivedQty: '2',
      },
    ])
    await repo.setUserLocations('U1', [LOC_1])
    const list = await repo.listPurchaseSummaries('U1')
    expect(list.map((r) => r.purchaseId)).toEqual(['P1'])
    expect(list[0]?.orderedTotal).toBe(10)
    expect(list[0]?.serverReceivedTotal).toBe(4)

    await repo.setUserLocations('U1', [])
    expect(await repo.listPurchaseSummaries('U1')).toEqual([])
    expect(await repo.listPurchaseSummaries(null)).toEqual([])
  })

  it('getPurchaseDetail menyembunyikan PO yang lokasinya tidak diizinkan', async () => {
    await repo.upsertPurchaseItems([
      {
        purchaseItemId: 'PI1',
        purchaseId: 'P1',
        itemMasterId: 'I1',
        qty: '10',
        uomId: 'U1',
        receivedQty: '0',
      },
    ])
    await repo.setUserLocations('U1', [LOC_1])
    const allowed = await repo.getPurchaseDetail('P1', 'U1')
    expect(allowed.purchase?.purchaseId).toBe('P1')
    expect(allowed.items).toHaveLength(1)

    const forbidden = await repo.getPurchaseDetail('P2', 'U1')
    expect(forbidden.purchase).toBeUndefined()
    expect(forbidden.items).toEqual([])
  })

  it('findPurchasesWithItem hanya menghitung dan menampilkan PO di lokasi yang diizinkan', async () => {
    await repo.upsertPurchases([
      {
        purchaseId: 'P3',
        number: 'PO-003',
        status: 'CHECKED',
        vendorId: 'V1',
        vendorName: 'Vendor A',
        locationId: LOC_2,
        userId: 'U2',
        companyId: '0',
        purchDate: '2025-10-27 00:00:00',
        totalAmount: '300',
      },
    ])
    await repo.upsertPurchaseItems([
      {
        purchaseItemId: 'PI1',
        purchaseId: 'P1',
        itemMasterId: 'I1',
        qty: '10',
        uomId: 'U1',
        receivedQty: '0',
      },
      {
        purchaseItemId: 'PI2',
        purchaseId: 'P2',
        itemMasterId: 'I1',
        qty: '5',
        uomId: 'U1',
        receivedQty: '0',
      },
      {
        purchaseItemId: 'PI3',
        purchaseId: 'P3',
        itemMasterId: 'I1',
        qty: '3',
        uomId: 'U1',
        receivedQty: '0',
      },
    ])
    await repo.setUserLocations('U1', [LOC_2])
    const result = await repo.findPurchasesWithItem('I1', 'P3', 'U1')
    expect(result.total).toBe(1)
    expect(result.rows.map((r) => r.purchaseId)).toEqual(['P2'])
  })

  it('markPurchasesPulled menyalakan ketiganya sekaligus: stale 0, cakupan terkini, waktu tarik', async () => {
    await repo.setUserLocations('U1', [LOC_1])
    await repo.setMeta(PURCHASES_STALE_META_KEY, '1')
    expect(await repo.isPullCoverageCurrent()).toBe(false)
    expect(await repo.getMeta(PURCHASES_PULLED_AT_META_KEY)).toBeNull()

    await repo.markPurchasesPulled()

    expect(await repo.getMeta(PURCHASES_STALE_META_KEY)).toBe('0')
    expect(await repo.isPullCoverageCurrent()).toBe(true)
    const pulledAt = await repo.getMeta(PURCHASES_PULLED_AT_META_KEY)
    expect(Number.isFinite(Date.parse(pulledAt ?? ''))).toBe(true)
    expect(await repo.isPurchaseListFresh(60_000)).toBe(true)
  })
})
