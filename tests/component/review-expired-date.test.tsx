// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalSession, LocalSessionItem } from '~/data/local-db'
import { SESSION_STATUS } from '~/core/contracts/constants'
import { formatExpiredDate, toLocalDateIso } from '~/core/receiving/expired-date'

/**
 * The expiry-date inputs on the review screen: what is saved and when, what blocks the send, and
 * the "apply to all empty rows" bar.
 *
 * Same stubbing as tests/component/session-cockpit-pick.test.tsx (router, store, session data),
 * plus the repository and the toast, so every write the screen makes can be observed. Nothing
 * here touches IndexedDB.
 */

const RAMA = { userId: 'U1', loginId: 'op_rama', fullName: 'Rama', companyId: '0' }

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  toast: vi.fn(),
  sync: vi.fn(async () => ({ ok: true, message: '' })),
  repo: {
    setLineExpiredDate: vi.fn(async () => undefined),
    applyExpiredDateToEmptyLines: vi.fn(async () => 2),
    updateSessionDraft: vi.fn(async () => undefined),
    finalizeSession: vi.fn(async () => undefined),
    setMeta: vi.fn(async () => undefined),
  },
}))

let currentSession: LocalSession
let currentLines: LocalSessionItem[] = []

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))

vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ user: RAMA, online: true, sync: mocks.sync }),
}))

vi.mock('~/features/receiving/hooks/use-session-data', () => ({
  useSessionData: () => ({
    session: currentSession,
    lines: currentLines,
    items: {
      IM1: { name: 'MINYAK GORENG 2L', code: '48000123' },
      IM2: { name: 'GULA PASIR 1KG', code: '48000124' },
    },
    purchaseItemMap: new Map(),
    unitMap: new Map([['U-KRT', 'KRT']]),
    purchaseProgress: null,
    overLineIds: new Set<string>(),
    excessByPurchaseItem: new Map<string, number>(),
    qtySummary: '12 KRT',
  }),
}))

vi.mock('~/data/local-repo', () => ({
  localRepo: mocks.repo,
  sessionTabKey: (sessionId: string) => `tab:${sessionId}`,
}))

vi.mock('~/platform/toast', () => ({ toast: mocks.toast }))

const { SessionReview } = await import('~/features/receiving/review/session-review')

/** A valid expiry day `years` years from today, as ISO. Day capped at 28 so no year lacks it. */
function futureIso(years: number): string {
  const [year, month, day] = toLocalDateIso(new Date()).split('-').map(Number)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${year! + years}-${pad(month!)}-${pad(Math.min(day!, 28))}`
}

function baseSession(): LocalSession {
  return {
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
}

function line(lineId: string, itemMasterId: string, expiredDate?: string | null): LocalSessionItem {
  return {
    lineId,
    sessionId: 'S1',
    purchaseItemId: `PI-${lineId}`,
    itemMasterId,
    barcode: '8991002103458',
    qty: 12,
    uomPurchaseId: 'U-KRT',
    uomId: 'U-PCS',
    convQty: 12,
    convFound: true,
    pickedManually: false,
    createdAt: '2026-10-06T01:05:00.000Z',
    ...(expiredDate === undefined ? {} : { expiredDate }),
  }
}

const L1_NAME = 'MINYAK GORENG 2L'
const L2_NAME = 'GULA PASIR 1KG'
const BULK_LABEL = 'Tanggal kedaluwarsa untuk semua baris yang masih kosong'

const field = (name: string) => screen.getByLabelText(`Tanggal kedaluwarsa ${name}`)
const typeInto = (input: HTMLElement, value: string) =>
  fireEvent.change(input, { target: { value } })

/** The send button is press-and-hold; two plain clicks are its keyboard / screen-reader path. */
function pressSend() {
  const button = screen.getByRole('button', { name: 'Selesaikan & kirim' })
  fireEvent.click(button)
  fireEvent.click(button)
}

beforeEach(() => {
  vi.clearAllMocks()
  currentSession = baseSession()
  // L1 already has a stored date; L2 has none yet.
  currentLines = [line('L1', 'IM1', '2030-03-04'), line('L2', 'IM2')]
  render(<SessionReview sessionId="S1" />)
})

describe('layar review — kolom tanggal kedaluwarsa', () => {
  it('menampilkan tanggal tersimpan sebagai dd/mm/yyyy dan kosong bila belum ada', () => {
    expect(field(L1_NAME)).toHaveValue('04/03/2030')
    expect(field(L2_NAME)).toHaveValue('')
  })

  it('mengetik angka memasang garis miring otomatis', () => {
    typeInto(field(L2_NAME), '15082027')
    expect(field(L2_NAME)).toHaveValue('15/08/2027')
  })

  it('blur dengan tanggal sah menyimpan bentuk ISO', async () => {
    const iso = futureIso(2)
    typeInto(field(L2_NAME), formatExpiredDate(iso))
    fireEvent.blur(field(L2_NAME))

    await waitFor(() => expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledWith('L2', iso))
  })

  it('blur dengan tanggal yang sudah lewat menampilkan galat dan tidak menyimpan', async () => {
    typeInto(field(L2_NAME), '01012020')
    fireEvent.blur(field(L2_NAME))

    expect(await screen.findByText(/Sudah lewat dari hari ini/)).toBeInTheDocument()
    expect(field(L2_NAME)).toHaveAttribute('aria-invalid', 'true')
    expect(mocks.repo.setLineExpiredDate).not.toHaveBeenCalled()
  })

  it('mengetik ulang menghapus galat yang tampil', async () => {
    typeInto(field(L2_NAME), '01012020')
    fireEvent.blur(field(L2_NAME))
    await screen.findByText(/Sudah lewat dari hari ini/)

    typeInto(field(L2_NAME), '0101202')
    expect(screen.queryByText(/Sudah lewat dari hari ini/)).toBeNull()
  })

  it('mengosongkan kolom lalu blur menyimpan null (tanpa tanggal)', async () => {
    typeInto(field(L1_NAME), '')
    fireEvent.blur(field(L1_NAME))

    await waitFor(() => expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledWith('L1', null))
  })

  it('tanggal dari kalender yang sah disimpan, yang sudah lewat ditolak', async () => {
    const picker = (name: string) =>
      screen
        .getByLabelText(`Tanggal kedaluwarsa ${name}`)
        .parentElement!.querySelector('input[type="date"]') as HTMLInputElement

    fireEvent.change(picker(L2_NAME), { target: { value: futureIso(1) } })
    await waitFor(() =>
      expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledWith('L2', futureIso(1)),
    )

    fireEvent.change(picker(L1_NAME), { target: { value: '2020-01-01' } })
    expect(await screen.findByText(/Sudah lewat dari hari ini/)).toBeInTheDocument()
    expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledTimes(1)
  })
})

describe('layar review — mengirim', () => {
  it('tanggal kosong tidak menghalangi pengiriman (opsional)', async () => {
    pressSend()

    await waitFor(() => expect(mocks.repo.finalizeSession).toHaveBeenCalledTimes(1))
    expect(mocks.repo.setLineExpiredDate).not.toHaveBeenCalled()
  })

  it('tanggal tidak valid memblokir pengiriman dan memindahkan fokus ke barisnya', async () => {
    typeInto(field(L2_NAME), '01012020')
    pressSend()

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        'danger',
        'Ada tanggal kedaluwarsa yang tidak valid. Perbaiki atau kosongkan.',
      ),
    )
    expect(mocks.repo.finalizeSession).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field(L2_NAME))
    expect(await screen.findByText(/Sudah lewat dari hari ini/)).toBeInTheDocument()
  })

  it('format yang belum lengkap juga memblokir pengiriman', async () => {
    typeInto(field(L2_NAME), '1508')
    pressSend()

    expect(await screen.findByText(/Format tanggal salah/)).toBeInTheDocument()
    expect(mocks.repo.finalizeSession).not.toHaveBeenCalled()
  })

  it('tanggal sah yang diketik tapi belum blur disimpan lebih dulu, lalu sesi difinalisasi', async () => {
    const iso = futureIso(2)
    typeInto(field(L2_NAME), formatExpiredDate(iso))
    pressSend()

    await waitFor(() => expect(mocks.repo.finalizeSession).toHaveBeenCalledTimes(1))
    expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledWith('L2', iso)
    const saved = mocks.repo.setLineExpiredDate.mock.invocationCallOrder[0]!
    const finalized = mocks.repo.finalizeSession.mock.invocationCallOrder[0]!
    expect(saved).toBeLessThan(finalized)
  })
})

describe('layar review — terapkan ke semua baris kosong', () => {
  it('menerapkan tanggal sah lewat repositori dan memberi tahu jumlah barisnya', async () => {
    const iso = futureIso(1)
    typeInto(screen.getByLabelText(BULK_LABEL), formatExpiredDate(iso))
    fireEvent.click(screen.getByRole('button', { name: 'Terapkan' }))

    await waitFor(() =>
      expect(mocks.repo.applyExpiredDateToEmptyLines).toHaveBeenCalledWith('S1', iso),
    )
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('success', 'Tanggal diterapkan ke 2 baris.'),
    )
  })

  it('isian yang belum diterapkan menahan pengiriman; sesudah Terapkan bisa dikirim', async () => {
    const bulk = screen.getByLabelText(BULK_LABEL)
    typeInto(bulk, formatExpiredDate(futureIso(1)))
    pressSend()

    expect(mocks.toast).toHaveBeenCalledWith(
      'danger',
      'Tanggal di isian atas belum diterapkan. Tekan Terapkan atau kosongkan.',
    )
    expect(mocks.repo.finalizeSession).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(bulk)

    fireEvent.click(screen.getByRole('button', { name: 'Terapkan' }))
    await waitFor(() => expect(bulk).toHaveValue(''))
    pressSend()
    await waitFor(() => expect(mocks.repo.finalizeSession).toHaveBeenCalledTimes(1))
  })

  it('tanggal kosong ditolak dengan pesan', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Terapkan' }))
    expect(screen.getByText('Isi tanggalnya dulu.')).toBeInTheDocument()
    expect(mocks.repo.applyExpiredDateToEmptyLines).not.toHaveBeenCalled()
  })

  it('tanggal yang sudah lewat ditolak dan tidak ditulis', () => {
    typeInto(screen.getByLabelText(BULK_LABEL), '01012020')
    fireEvent.click(screen.getByRole('button', { name: 'Terapkan' }))
    expect(screen.getByText(/Sudah lewat dari hari ini/)).toBeInTheDocument()
    expect(mocks.repo.applyExpiredDateToEmptyLines).not.toHaveBeenCalled()
  })
})

describe('layar review — meninggalkan layar', () => {
  it('tombol Back perangkat (ditutup tanpa blur) tetap menyimpan tanggal sah saja', () => {
    const iso = futureIso(2)
    typeInto(field(L1_NAME), '1508')
    typeInto(field(L2_NAME), formatExpiredDate(iso))
    cleanup()

    expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledTimes(1)
    expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledWith('L2', iso)
  })

  it('"Ubah item" menyimpan tanggal sah yang belum tersimpan sebelum pindah', async () => {
    const iso = futureIso(2)
    typeInto(field(L2_NAME), formatExpiredDate(iso))
    fireEvent.click(screen.getByRole('button', { name: 'Ubah item' }))

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1))
    expect(mocks.repo.setLineExpiredDate).toHaveBeenCalledWith('L2', iso)
    expect(mocks.repo.updateSessionDraft).toHaveBeenCalledTimes(1)
  })
})
