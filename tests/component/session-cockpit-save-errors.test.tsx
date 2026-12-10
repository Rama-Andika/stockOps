// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalSession, LocalSessionItem } from '~/data/local-db'
import { localRepo } from '~/data/local-repo'
import { getToasts } from '~/platform/toast'
import { SESSION_STATUS } from '~/core/contracts/constants'

/**
 * A write to the device storage can fail (storage full, database blocked by another tab). The
 * scan screen must say so, or the operator believes the change was saved.
 */

const RAMA = { userId: 'U1', loginId: 'op_rama', fullName: 'Rama', companyId: '0' }
const navigate = vi.fn()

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
  qty: 12,
  uomPurchaseId: 'U-KRT',
  uomId: 'U-PCS',
  convQty: 12,
  convFound: true,
  pickedManually: false,
  createdAt: '2026-10-06T01:05:00.000Z',
}

// The saved tab is the only live query with a `null` fallback and a single dependency. Answering
// 'items' opens the item list, which is where lines are edited and the session is cancelled.
vi.mock('~/data/use-live', () => ({
  useLive: <T,>(_querier: () => Promise<T>, deps: readonly unknown[], fallback: T) =>
    (fallback === null && deps.length === 1 ? 'items' : fallback) as T,
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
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
    qtySummary: '12 KRT',
  }),
}))

const { SessionCockpit } = await import('~/features/receiving/cockpit/session-cockpit')

const STORAGE_FULL = new Error('QuotaExceededError')
const messages = () => getToasts().map((item) => item.text)

/** The hold button, activated the way a screen reader does it: two presses. */
function confirmHold(label: string) {
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(screen.getByRole('button', { name: `Tekan lagi untuk mengonfirmasi: ${label}` }))
}

function openEditSheet() {
  render(<SessionCockpit sessionId="S1" />)
  fireEvent.click(screen.getByRole('button', { name: /MINYAK GORENG 2L/ }))
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('kokpit: gagal menyimpan', () => {
  it('ubah qty gagal: operator diberi tahu', async () => {
    vi.spyOn(localRepo, 'setLineQty').mockRejectedValue(STORAGE_FULL)
    openEditSheet()

    fireEvent.click(screen.getByLabelText('Tambah qty satu satuan PO'))

    await waitFor(() => expect(messages()).toContain('Qty gagal disimpan. Coba lagi.'))
  })

  it('hapus item gagal: operator diberi tahu', async () => {
    vi.spyOn(localRepo, 'removeLine').mockRejectedValue(STORAGE_FULL)
    openEditSheet()

    confirmHold('Hapus item ini')

    await waitFor(() => expect(messages()).toContain('Item gagal dihapus. Coba lagi.'))
  })

  it('batalkan sesi gagal: operator diberi tahu dan tetap di layar ini', async () => {
    vi.spyOn(localRepo, 'deleteSession').mockRejectedValue(STORAGE_FULL)
    render(<SessionCockpit sessionId="S1" />)

    confirmHold('Batalkan sesi ini')

    await waitFor(() => expect(messages()).toContain('Sesi gagal dihapus. Coba lagi.'))
    expect(navigate).not.toHaveBeenCalled()
  })
})
