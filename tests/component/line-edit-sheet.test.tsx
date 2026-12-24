// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalSessionItem } from '~/data/local-db'
import { MAX_SCAN_QTY } from '~/core/contracts/constants'

const toast = vi.hoisted(() => vi.fn())
vi.mock('~/platform/toast', () => ({ toast }))

const { LineEditSheet } = await import('~/features/receiving/cockpit/line-edit-sheet')

const line = { lineId: 'L1', qty: 5, convQty: 1 } as unknown as LocalSessionItem
const onQtyChange = vi.fn()

const show = (shown: LocalSessionItem = line) =>
  render(
    <LineEditSheet
      line={shown}
      itemName="GULA"
      purchaseUnit="PCS"
      stockUnit="PCS"
      orderedText="Dipesan 10"
      onQtyChange={onQtyChange}
      onRemove={vi.fn()}
      onClose={vi.fn()}
    />,
  )

const enter = (value: string) => {
  const input = screen.getByRole('textbox', { name: 'Qty GULA' })
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('batas qty di editor baris', () => {
  it.each([String(MAX_SCAN_QTY + 1), '0.001', '0'])('menolak %s', (value) => {
    show()
    enter(value)

    expect(onQtyChange).not.toHaveBeenCalled()
    expect(toast).toHaveBeenCalledWith('danger', expect.any(String))
  })

  it('menerima qty wajar', () => {
    show()
    enter('12,5')

    expect(onQtyChange).toHaveBeenCalledWith(12.5)
  })

  it('tombol +1 tidak melewati batas', () => {
    show()
    fireEvent.change(screen.getByRole('textbox', { name: 'Qty GULA' }), {
      target: { value: String(MAX_SCAN_QTY) },
    })
    fireEvent.click(screen.getByRole('button', { name: /Tambah qty/ }))

    expect(onQtyChange).not.toHaveBeenCalled()
  })

  it('baris yang sudah di atas batas masih bisa ditutup dan dikurangi', () => {
    show({ ...line, qty: MAX_SCAN_QTY + 20_000 })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Qty GULA' }), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: /Kurang/ }))

    expect(toast).not.toHaveBeenCalled()
    expect(onQtyChange).toHaveBeenLastCalledWith(MAX_SCAN_QTY + 19_999)
  })
})
