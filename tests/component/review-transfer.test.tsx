// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalPurchaseItem, LocalSession, LocalSessionItem } from '~/data/local-db'
import { SESSION_STATUS } from '~/core/contracts/constants'

/**
 * The review screen of a transfer: what has to be done before the difference documents are
 * written. Stubbed like tests/component/review-expired-date.test.tsx; nothing touches IndexedDB.
 */

const RAMA = { userId: 'U1', loginId: 'op_rama', fullName: 'Rama', companyId: '0' }

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  toast: vi.fn(),
  sync: vi.fn(async () => ({ ok: true, message: '' })),
  repo: {
    updateSessionDraft: vi.fn(async () => undefined),
    finalizeSession: vi.fn(async () => undefined),
    setMeta: vi.fn(async () => undefined),
    getItemMasters: vi.fn(async () => new Map([['IM1', { name: 'MINYAK GORENG 2L' }]])),
  },
}))

let currentSession: LocalSession
let currentLines: LocalSessionItem[] = []

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
}))

vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ user: RAMA, online: true, sync: mocks.sync }),
}))

vi.mock('~/features/receiving/hooks/use-session-data', () => ({
  useSessionData: () => ({
    session: currentSession,
    lines: currentLines,
    items: { IM1: { name: 'MINYAK GORENG 2L', code: '48000123' } },
    purchaseItemMap: new Map([
      ['900:IM1', { purchaseItemId: '900:IM1', itemMasterId: 'IM1', qty: '10', uomId: 'U-PCS' }],
    ]) as unknown as Map<string, LocalPurchaseItem>,
    unitMap: new Map([['U-PCS', 'PCS']]),
    purchaseProgress: null,
    overLineIds: new Set<string>(),
    excessByPurchaseItem: new Map<string, number>(),
    qtySummary: '',
  }),
}))

vi.mock('~/data/use-live', () => ({
  useLive: <T,>(_querier: () => Promise<T>, _deps: readonly unknown[], fallback: T) => fallback,
}))

vi.mock('~/data/local-repo', () => ({
  localRepo: mocks.repo,
  sessionTabKey: (sessionId: string) => `tab:${sessionId}`,
}))

vi.mock('~/platform/toast', () => ({ toast: mocks.toast }))

const { SessionReview } = await import('~/features/receiving/review/session-review')

const session = (): LocalSession => ({
  sessionId: 'S1',
  purchaseId: '900',
  purchaseNumber: '28110250009',
  vendorName: 'BALI MADOLAN',
  kind: 'TRANSFER',
  userId: RAMA.userId,
  userFullName: RAMA.fullName,
  userLoginId: RAMA.loginId,
  deviceId: 'D1',
  status: SESSION_STATUS.RUNNING,
  invoiceNumber: '',
  doNumber: '',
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
})

const counted = (qty: number): LocalSessionItem => ({
  lineId: 'line-1',
  sessionId: 'S1',
  purchaseItemId: '900:IM1',
  itemMasterId: 'IM1',
  barcode: '8991002103458',
  qty,
  uomPurchaseId: 'U-PCS',
  uomId: 'U-PCS',
  convQty: 1,
  convFound: true,
  pickedManually: false,
  createdAt: '2026-10-06T01:05:00.000Z',
})

/** The send button is press-and-hold; two plain clicks are its keyboard / screen-reader path. */
function pressSend() {
  const button = screen.getByRole('button', { name: 'Selesaikan & kirim' })
  fireEvent.click(button)
  fireEvent.click(button)
}

const tick = () => fireEvent.click(screen.getByRole('checkbox'))

const typeNote = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: /Catatan|Alasan/ }), { target: { value } })

beforeEach(() => {
  vi.clearAllMocks()
  currentSession = session()
  currentLines = [counted(8)]
})

afterEach(cleanup)

describe('review transfer: catatan', () => {
  it('yang diketik ikut terkirim', async () => {
    render(<SessionReview sessionId="S1" />)

    typeNote('dus penyok')
    tick()
    pressSend()

    await waitFor(() => expect(mocks.repo.finalizeSession).toHaveBeenCalled())
    expect(mocks.repo.finalizeSession).toHaveBeenCalledWith(
      'S1',
      expect.objectContaining({ transferNote: 'dus penyok' }),
    )
  })

  it('yang tersimpan tampil lagi, dan ikut tersimpan saat keluar', async () => {
    currentSession = { ...session(), transferNote: 'catatan lama' }
    render(<SessionReview sessionId="S1" />)

    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('catatan lama')
    fireEvent.click(screen.getByRole('button', { name: 'Kembali ke layar scan' }))

    await waitFor(() => expect(mocks.repo.updateSessionDraft).toHaveBeenCalled())
    expect(mocks.repo.updateSessionDraft).toHaveBeenCalledWith(
      'S1',
      expect.objectContaining({ transferNote: 'catatan lama' }),
    )
  })
})

describe('review transfer: konfirmasi selisih', () => {
  it('ada selisih dan belum dicentang: tidak dikirim', async () => {
    render(<SessionReview sessionId="S1" />)

    pressSend()

    await waitFor(() => expect(mocks.toast).toHaveBeenCalled())
    expect(mocks.repo.finalizeSession).not.toHaveBeenCalled()
  })

  it('qty pas: tidak ada kotak, langsung bisa dikirim', async () => {
    currentLines = [counted(10)]
    render(<SessionReview sessionId="S1" />)

    expect(screen.queryByRole('checkbox')).toBeNull()
    pressSend()

    await waitFor(() => expect(mocks.repo.finalizeSession).toHaveBeenCalled())
  })

  it('centang gugur bila selisihnya berubah', () => {
    const view = render(<SessionReview sessionId="S1" />)
    tick()

    currentLines = [counted(7)]
    view.rerender(<SessionReview sessionId="S1" />)

    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
  })
})

describe('review transfer: tidak ada barang diterima', () => {
  beforeEach(() => {
    currentLines = []
  })

  it('butuh centang dan alasan', async () => {
    render(<SessionReview sessionId="S1" />)

    pressSend()
    tick()
    pressSend()

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(2))
    expect(mocks.repo.finalizeSession).not.toHaveBeenCalled()
  })

  it('dengan keduanya dikirim sebagai tidak ada barang', async () => {
    render(<SessionReview sessionId="S1" />)

    typeNote('truk kosong')
    tick()
    pressSend()

    await waitFor(() => expect(mocks.repo.finalizeSession).toHaveBeenCalled())
    expect(mocks.repo.finalizeSession).toHaveBeenCalledWith(
      'S1',
      expect.objectContaining({ nothingReceived: true, transferNote: 'truk kosong' }),
    )
  })
})
