// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Tab Transfer pada daftar dokumen, dan alasan sebuah transfer tidak bisa dimulai. */

const transfer = {
  purchaseId: '900',
  number: '28110250009',
  status: 'IN TRANSIT',
  vendorName: 'BALI MADOLAN',
  locationId: 'L2',
  purchDate: '2025-10-25 08:00:00',
  kind: 'TRANSFER' as const,
  locked: false,
}
const order = {
  purchaseId: '100',
  number: 'PO10250001',
  status: 'CHECKED',
  vendorName: 'CV Berkah Jaya',
  locationId: 'L2',
  purchDate: '2025-10-20',
}
const totals = {
  orderedTotal: 15,
  serverReceivedTotal: 0,
  localPendingTotal: 0,
  totalReceivedTotal: 0,
  progress: 'NONE',
}

let detailPurchase: Record<string, unknown> = transfer
let inFlight = new Map<string, string>()

vi.mock('~/platform/toast', () => ({ toast: vi.fn() }))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
}))

vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: unknown) => unknown) =>
    selector({
      user: { userId: 'U1' },
      deviceId: 'PDT-1',
      online: true,
      pullProgress: { running: false },
    }),
}))

vi.mock('~/data/use-live', async () => {
  const { useEffect, useState } = await import('react')
  return {
    useLive: <T,>(querier: () => Promise<T>, deps: readonly unknown[], fallback: T) => {
      const [value, setValue] = useState<T>(fallback)
      useEffect(() => {
        void querier().then(setValue)
      }, deps as unknown[])
      return value
    },
  }
})

vi.mock('~/data/local-repo', () => ({
  localRepo: {
    listPurchaseSummaries: async () => [
      { ...order, ...totals },
      { ...transfer, ...totals },
    ],
    listLocations: async () => [{ locationId: 'L2', name: 'CM TAMAN GRIYA' }],
    getUserLocationIds: async () => new Set(['L2']),
    hasLearnedUserLocations: async () => true,
    runningSessions: async () => [],
    transfersInFlight: async () => inFlight,
    getPurchaseDetail: async () => ({
      purchase: detailPurchase,
      items: [],
      progress: totals,
    }),
    db: { units: { toArray: async () => [] } },
  },
}))

const { PoList } = await import('~/features/purchase-orders/po-list')
const { PoDetail } = await import('~/features/purchase-orders/po-detail')

beforeEach(() => {
  detailPurchase = transfer
  inFlight = new Map()
})

afterEach(cleanup)

describe('daftar dokumen', () => {
  it('memisahkan PO dan transfer per tab', async () => {
    render(<PoList />)
    expect(await screen.findByText('PO10250001')).toBeTruthy()
    expect(screen.queryByText('28110250009')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Transfer' }))

    expect(await screen.findByText('28110250009')).toBeTruthy()
    expect(screen.getByText('Dari BALI MADOLAN')).toBeTruthy()
    expect(screen.queryByText('PO10250001')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Saring menurut progres' })).toBeNull()
  })
})

describe('detail transfer', () => {
  const start = () => screen.getByRole('button', { name: 'Mulai Penerimaan' }) as HTMLButtonElement

  it('bisa dimulai', async () => {
    render(<PoDetail purchaseId="900" />)
    expect(await screen.findByText('Dari BALI MADOLAN')).toBeTruthy()
    expect(start().disabled).toBe(false)
  })

  it('terkunci bila stok transit tidak ada', async () => {
    detailPurchase = { ...transfer, locked: true }
    render(<PoDetail purchaseId="900" />)
    expect(await screen.findByText(/belum bisa diterima/)).toBeTruthy()
    expect(start().disabled).toBe(true)
  })

  it('mengarahkan ke sesi yang masih menunggu terkirim', async () => {
    inFlight = new Map([['900', 'S1']])
    render(<PoDetail purchaseId="900" />)
    expect(await screen.findByRole('button', { name: 'Lihat sesi yang menunggu' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Mulai Penerimaan' })).toBeNull()
  })
})
