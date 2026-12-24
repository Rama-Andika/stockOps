// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TransferDiffCard } from '~/features/receiving/review/transfer-diff-card'
import { diffQuantities } from '~/core/transfer/quantities'

afterEach(cleanup)

const sent = new Map([
  ['A', 10],
  ['B', 5],
])

const show = (scanned: Map<string, number>, removed: string[] = []) =>
  render(
    <TransferDiffCard
      diffs={diffQuantities(sent, scanned)}
      removedItemIds={removed}
      itemName={(id) => `BARANG ${id}`}
      unitName={() => 'PCS'}
      fromName="GUDANG"
      note=""
      onNoteChange={vi.fn()}
      confirmed={false}
      onConfirmedChange={vi.fn()}
    />,
  )

describe('kartu selisih transfer', () => {
  it('qty pas: tidak ada dokumen tambahan dan tidak minta catatan', () => {
    show(new Map(sent))

    expect(screen.getByText(/Tidak ada dokumen tambahan/)).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('barang yang sudah dihapus admin disebut, bukan dinyatakan sama', () => {
    show(new Map(sent), ['C'])

    expect(screen.getByText('BARANG C')).toBeTruthy()
    expect(screen.getByText(/Hapus barisnya/)).toBeTruthy()
    expect(screen.queryByText(/Tidak ada dokumen tambahan/)).toBeNull()
  })

  it('menyebut item kurang dan lebih serta dokumen yang akan dibuat', () => {
    show(new Map([['A', 12]]))

    expect(screen.getByText('BARANG A')).toBeTruthy()
    expect(screen.getByText('BARANG B')).toBeTruthy()
    expect(screen.getByText(/dokumen retur/)).toBeTruthy()
    expect(screen.getByText(/dokumen transfer tambahan/)).toBeTruthy()
    expect(screen.getByRole('textbox')).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: /menghitung ulang/ })).toBeTruthy()
  })
})
