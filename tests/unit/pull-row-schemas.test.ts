import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  itemRowSchema,
  locationRowSchema,
  purchaseItemRowSchema,
  purchaseRowSchema,
  unitRowSchema,
  vendorItemRowSchema,
  vendorRowSchema,
} from '~/core/contracts/schemas'

const purchase = {
  purchaseId: '720593553946113952',
  number: 'PO10250001',
  status: 'CHECKED',
  vendorId: '6000001',
  vendorName: 'BALI LESTARI KOSMETIK',
  locationId: '5044048676177565078',
  userId: '1200001',
  companyId: '0',
  purchDate: '2025-10-25 00:00:00',
  totalAmount: '100000.00',
}

describe('skema baris pull', () => {
  it('menerima baris persis seperti yang dikirim server', () => {
    expect(purchaseRowSchema.parse(purchase)).toEqual(purchase)
    expect(
      purchaseItemRowSchema.parse({
        purchaseItemId: '1',
        purchaseId: '2',
        itemMasterId: '3',
        qty: '10',
        uomId: '4',
        receivedQty: '0',
      }),
    ).toBeTruthy()
    expect(
      itemRowSchema.parse({
        itemMasterId: '1',
        code: null,
        barcode: null,
        barcode2: null,
        barcode3: null,
        name: 'BARANG',
        uomStockId: '2',
        uomPurchaseId: '3',
      }),
    ).toBeTruthy()
    expect(unitRowSchema.parse({ uomId: '1', unit: 'PCS' })).toBeTruthy()
    expect(
      vendorRowSchema.parse({ vendorId: '1', code: null, name: 'V', dueDate: null }),
    ).toBeTruthy()
    expect(
      vendorItemRowSchema.parse({
        vendorItemId: '1',
        vendorId: '2',
        itemMasterId: '3',
        uomPurchase: '4',
        convQty: '12',
      }),
    ).toBeTruthy()
    expect(locationRowSchema.parse({ locationId: '6660031', name: 'CM TAMAN GRIYA' })).toBeTruthy()
  })

  it('menerima ID kosong: kolom NULL di ERP sampai sebagai teks kosong dan tidak boleh menggagalkan unduhan', () => {
    const dirty = { ...purchase, vendorId: '', locationId: '', userId: '' }
    expect(purchaseRowSchema.parse(dirty).vendorId).toBe('')
  })

  it('menolak baris yang kehilangan satu kolom', () => {
    const { vendorName: _missing, ...incomplete } = purchase
    expect(purchaseRowSchema.safeParse(incomplete).success).toBe(false)
  })

  it('menolak kolom bertipe lain', () => {
    expect(purchaseRowSchema.safeParse({ ...purchase, totalAmount: 100000 }).success).toBe(false)
    expect(purchaseRowSchema.safeParse({ ...purchase, vendorId: 6000001 }).success).toBe(false)
  })

  it('kolom yang boleh null tidak boleh hilang (undefined ditolak, null diterima)', () => {
    expect(purchaseRowSchema.safeParse({ ...purchase, number: null }).success).toBe(true)
    expect(purchaseRowSchema.safeParse({ ...purchase, number: undefined }).success).toBe(false)
  })

  it('membuang kolom tambahan dari server yang lebih baru', () => {
    const parsed = purchaseRowSchema.parse({ ...purchase, kolomBaru: 'x' })
    expect('kolomBaru' in parsed).toBe(false)
  })

  it('memeriksa 50 ribu baris dalam waktu wajar', () => {
    const rows = Array.from({ length: 50_000 }, (_, index) => ({
      itemMasterId: String(7_000_000 + index),
      code: `C${index}`,
      barcode: `B${index}`,
      barcode2: null,
      barcode3: null,
      name: `BARANG UJI NOMOR ${index}`,
      uomStockId: '504404793498968532',
      uomPurchaseId: '504404795314333035',
    }))
    const started = performance.now()
    const parsed = z.array(itemRowSchema).parse(rows)
    const elapsed = performance.now() - started

    expect(parsed).toHaveLength(50_000)
    // Not a benchmark: only a coarse guard against a validation that would make a download crawl.
    // The limit is far above the real cost (well under a second) so a busy test machine cannot fail it.
    expect(elapsed).toBeLessThan(30_000)
  })
})
