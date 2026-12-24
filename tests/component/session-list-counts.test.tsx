// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The numbers in the send strip of the receiving screen must describe the rows below it. The
 * list hides colleagues' sessions that sit in locations this operator may not see, while the
 * store's `pendingCount` counts every session on the device; a strip that said "3 dokumen belum
 * terkirim" above one visible row would read as a lost document.
 *
 * The strip and the list are replaced by stubs so the test sees exactly what SessionList hands
 * them: the strip stub prints its two counts, and the store is given a `pendingCount` (3) that is
 * deliberately different from what the visible rows add up to.
 */
const mocks = vi.hoisted(() => ({
  rows: {
    value: [] as Array<{ sessionId: string; status: string; userId: string; kind?: string }>,
  },
}))

vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      online: true,
      syncing: false,
      pendingCount: 3,
      sync: vi.fn(async () => ({ ok: true, message: '' })),
      user: { userId: 'U1', loginId: 'op', fullName: 'Operator', companyId: '0' },
    }),
}))

vi.mock('~/data/local-repo', () => ({
  localRepo: {
    listSessionsVisibleTo: () => Promise.resolve(mocks.rows.value),
    countItemsBySession: () => Promise.resolve(new Map<string, number>()),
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

vi.mock('~/features/sync/send-status-strip', () => ({
  SendStatusStrip: ({
    pendingCount,
    runningCount,
  }: {
    pendingCount: number
    runningCount: number
  }) => <p>{`pending:${pendingCount} running:${runningCount}`}</p>,
}))

vi.mock('~/features/receiving/session/session-group-list', () => ({
  SessionGroupList: ({ sessions }: { sessions: Array<{ sessionId: string }> }) => (
    <p>{`rows:${sessions.map((session) => session.sessionId).join()}`}</p>
  ),
}))

const { SessionList } = await import('~/features/receiving/session/session-list')

beforeEach(() => {
  mocks.rows.value = []
})

describe('daftar penerimaan: angka pada strip kirim', () => {
  it('menghitung dokumen belum terkirim dari baris yang terlihat, bukan dari seluruh perangkat', async () => {
    mocks.rows.value = [
      { sessionId: 'S1', status: 'PENDING', userId: 'U1' },
      { sessionId: 'S2', status: 'FAILED', userId: 'U2' },
      { sessionId: 'S3', status: 'SYNCED', userId: 'U1' },
      { sessionId: 'S4', status: 'REJECTED', userId: 'U1' },
    ]

    render(<SessionList />)

    // Two of the four visible sessions are still on the device; the store says 3, which also
    // counts sessions this list hides.
    await waitFor(() => expect(screen.getByText(/pending:2 /)).toBeInTheDocument())
  })

  it('menghitung sesi berjalan yang terlihat pada strip yang sama', async () => {
    mocks.rows.value = [
      { sessionId: 'S1', status: 'RUNNING', userId: 'U1' },
      { sessionId: 'S2', status: 'RUNNING', userId: 'U2' },
    ]

    render(<SessionList />)

    await waitFor(() => expect(screen.getByText('pending:0 running:2')).toBeInTheDocument())
  })
})

describe('daftar penerimaan: saring jenis dokumen', () => {
  it('menyaring baris saja; angka peringatan tetap menghitung semua', async () => {
    mocks.rows.value = [
      { sessionId: 'po', status: 'PENDING', userId: 'U1' },
      { sessionId: 'trf', status: 'RUNNING', userId: 'U1', kind: 'TRANSFER' },
    ]
    render(<SessionList />)
    await waitFor(() => expect(screen.getByText('rows:po,trf')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Transfer' }))
    expect(screen.getByText('rows:trf')).toBeTruthy()
    expect(screen.getByText('pending:1 running:1')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'PO' }))
    expect(screen.getByText('rows:po')).toBeTruthy()
    expect(screen.getByText('pending:1 running:1')).toBeTruthy()
  })
})
