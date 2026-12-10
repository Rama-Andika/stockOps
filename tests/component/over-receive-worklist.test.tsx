// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const { overReceiveWorklist } = vi.hoisted(() => ({
  overReceiveWorklist: vi.fn(async (_input: unknown) => []),
}))

vi.mock('~/features/sync/admin-transport', () => ({
  serverAdminTransport: { overReceiveWorklist },
}))
vi.mock('~/app/app-bar', () => ({ AppBar: () => null }))
vi.mock('~/app/store/app-store', () => ({
  useAppStore: (selector: (state: { user: { userId: string } }) => unknown) =>
    selector({ user: { userId: 'U9' } }),
}))
// A shared PDT: the colleague's credential is cached next to the signed-in operator's.
vi.mock('~/data/local-repo', () => ({
  localRepo: {
    listCredentialFingerprints: async () => [
      { userId: 'U1', loginId: 'op_rama', fingerprint: 'fp-rama' },
      { userId: 'U9', loginId: 'op_budi', fingerprint: 'fp-budi' },
    ],
  },
}))

const { OverReceiveWorklist } = await import(
  '~/features/receiving/over-receive/over-receive-worklist'
)

describe('layar kelebihan terima', () => {
  it('hanya mengirim kredensial operator yang sedang login', async () => {
    render(<OverReceiveWorklist />)

    expect(await screen.findByText('Tidak ada kelebihan terima yang menunggu.')).toBeInTheDocument()
    expect(overReceiveWorklist).toHaveBeenCalledWith({
      limit: 50,
      credentials: [{ userId: 'U9', loginId: 'op_budi', fingerprint: 'fp-budi' }],
    })
  })
})
