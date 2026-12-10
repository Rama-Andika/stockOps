// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { LocalSession, LocalSessionItem } from '~/data/local-db'
import { localRepo } from '~/data/local-repo'
import { savePreferences } from '~/platform/preferences'
import { SESSION_STATUS } from '~/core/contracts/constants'

/**
 * The result card on the scan tab names the last item added. Once that line is deleted from the item
 * tab the card has to go too, or it keeps telling the operator the item is counted.
 */

const RAMA = { userId: 'U1', loginId: 'op_rama', fullName: 'Rama', companyId: '0' }

const session: LocalSession = {
  sessionId: 'S1',
  purchaseId: 'P1',
  purchaseNumber: 'PO10250001',
  vendorName: 'CV Berkah Jaya',
  userId: RAMA.userId,
  userFullName: RAMA.fullName,
  userLoginId: RAMA.loginId,
  deviceId: 'D1',
  status: SESSION_STATUS.RUNNING,
  invoiceNumber: 'INV-1',
  doNumber: 'DO-1',
  receiveDate: '2026-10-06 08:00:00',
  createdAt: '2026-10-06T01:00:00.000Z',
  updatedAt: '2026-10-06T01:00:00.000Z',
  finalizedAt: null,
  syncedAt: null,
  receiveId: null,
  number: null,
  lastError: null,
  failureCode: null,
  overReceive: false,
  excessTotal: 0,
  sequence: 1,
}

const line: LocalSessionItem = {
  lineId: 'L1',
  sessionId: 'S1',
  purchaseItemId: 'PI1',
  itemMasterId: 'IM1',
  barcode: '8991002103458',
  qty: 1,
  uomPurchaseId: 'U-KRT',
  uomId: 'U-PCS',
  convQty: 12,
  convFound: true,
  pickedManually: false,
  createdAt: '2026-10-06T01:05:00.000Z',
}

let savedTab: 'scan' | 'items' = 'scan'

// The saved tab is the only live query with a `null` fallback and a single dependency.
vi.mock('~/data/use-live', () => ({
  useLive: <T,>(_querier: () => Promise<T>, deps: readonly unknown[], fallback: T) =>
    (fallback === null && deps.length === 1 ? savedTab : fallback) as T,
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => () => undefined,
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))

vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: { user: typeof RAMA }) => unknown) => selector({ user: RAMA }),
}))

vi.mock('~/features/receiving/hooks/use-session-data', () => ({
  useSessionData: () => ({
    session,
    lines: [line],
    items: { IM1: { name: 'MINYAK GORENG 2L', code: '48000123' } },
    purchaseItemMap: new Map(),
    unitMap: new Map([['U-KRT', 'KRT']]),
    purchaseProgress: null,
    overLineIds: new Set<string>(),
    excessByPurchaseItem: new Map<string, number>(),
    qtySummary: '1 KRT',
  }),
}))

vi.mock('~/features/receiving/scanning', () => ({
  addScannedItem: async () => ({
    ok: true,
    message: '',
    line,
    resolution: {
      status: 'OK',
      item: { name: 'MINYAK GORENG 2L', code: '48000123' },
      purchaseItem: { qty: '10', receivedQty: '0' },
    },
  }),
  addPickedItem: vi.fn(),
}))

const { SessionCockpit } = await import('~/features/receiving/cockpit/session-cockpit')

describe('kokpit: kartu hasil scan sesudah itemnya dihapus', () => {
  it('kartu ikut hilang', async () => {
    savePreferences({
      feedbackBeep: false,
      feedbackVibrate: false,
      theme: 'light',
      manualPick: false,
      hideScanKeyboard: false,
    })
    vi.spyOn(localRepo, 'removeLine').mockResolvedValue(undefined)
    const view = render(<SessionCockpit sessionId="S1" />)

    fireEvent.change(screen.getByLabelText('Barcode atau kode barang'), {
      target: { value: '8991002103458' },
    })
    fireEvent.click(screen.getByLabelText('Tambah ke sesi'))
    await screen.findByRole('button', { name: 'Batalkan scan ini' })

    savedTab = 'items'
    view.rerender(<SessionCockpit sessionId="S1" />)
    fireEvent.click(screen.getByRole('button', { name: /MINYAK GORENG 2L/ }))
    // The hold button, activated the way a screen reader does it: two presses.
    fireEvent.click(screen.getByRole('button', { name: 'Hapus item ini' }))
    fireEvent.click(
      screen.getByRole('button', { name: 'Tekan lagi untuk mengonfirmasi: Hapus item ini' }),
    )

    savedTab = 'scan'
    view.rerender(<SessionCockpit sessionId="S1" />)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Batalkan scan ini' })).toBeNull(),
    )
  })
})
