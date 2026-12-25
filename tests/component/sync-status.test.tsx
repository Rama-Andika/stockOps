// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The receiving list has its own send strip, so the app bar row must stay out of its way there,
 * without going quiet about something the strip does not say.
 */
const mocks = vi.hoisted(() => ({
  path: '/sessions',
  stale: '0',
  pendingCount: 1,
  rows: [] as Array<{ status: string }>,
}))

vi.mock('@tanstack/react-router', () => ({ useLocation: () => ({ pathname: mocks.path }) }))

vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      online: true,
      syncing: false,
      pendingCount: mocks.pendingCount,
      sync: vi.fn(),
      user: { userId: 'U1' },
    }),
}))

const listSessionsVisibleTo = vi.fn(() => Promise.resolve(mocks.rows))

vi.mock('~/data/local-repo', () => ({
  localRepo: {
    listSessionsVisibleTo: () => listSessionsVisibleTo(),
    getMeta: () => Promise.resolve(mocks.stale),
  },
}))

vi.mock('~/data/use-live', async () => {
  const { useEffect, useState } = await import('react')
  return {
    useLive: <T,>(querier: () => Promise<T>, deps: readonly unknown[], fallback: T) => {
      const [value, setValue] = useState<T>(fallback)
      useEffect(() => {
        let alive = true
        void querier().then((next) => {
          if (alive) setValue(next)
        })
        return () => {
          alive = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})

vi.mock('~/platform/toast', () => ({ toast: vi.fn() }))

const { SyncStatus } = await import('~/features/sync/sync-status')

const sendButton = () => screen.queryByRole('button', { name: /kirim/i })

beforeEach(() => {
  mocks.path = '/sessions'
  mocks.stale = '0'
  mocks.pendingCount = 1
  mocks.rows = [{ status: 'PENDING' }]
  listSessionsVisibleTo.mockClear()
})

describe('baris kirim di bar atas', () => {
  it('tidak mengulang strip milik layar Penerimaan', async () => {
    render(<SyncStatus />)
    await waitFor(() => expect(listSessionsVisibleTo).toHaveBeenCalled())
    expect(sendButton()).toBeNull()
  })

  it('tetap tampil di layar lain', () => {
    mocks.path = '/pos'
    render(<SyncStatus />)
    expect(sendButton()).not.toBeNull()
  })

  it('tetap tampil bila ada dokumen tertahan yang tidak terlihat di daftar', async () => {
    mocks.pendingCount = 2
    render(<SyncStatus />)
    await waitFor(() => expect(sendButton()).not.toBeNull())
    expect(screen.getByText('2 dokumen belum terkirim')).toBeTruthy()
  })

  it('tetap tampil bila daftar dokumen mungkin usang', async () => {
    mocks.stale = '1'
    render(<SyncStatus />)
    await waitFor(() =>
      expect(screen.queryByText('Daftar dokumen mungkin belum diperbarui.')).not.toBeNull(),
    )
  })
})
