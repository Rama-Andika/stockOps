// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createAppStore } from '~/app/store/app-store'
import { AppStoreProvider } from '~/app/store/app-store-provider'
import type { CurrentUser } from '~/app/store/types'

/**
 * The automatic sync as the app frame starts it. It must run whenever a user is signed in and the
 * device is online, NOT only when something is queued: every sync also asks the server which
 * locations the device's users may work in, and a device with nothing to send still has to learn
 * them. It must also say it is automatic, because only an automatic sync leaves a session that the
 * server refused for location access alone for its pause (see ACCESS_RETRY_BACKOFF_MS).
 */
const OPERATOR: CurrentUser = {
  userId: '1200001',
  loginId: 'pdt',
  fullName: 'Operator',
  companyId: '0',
}

function renderProvider(user: CurrentUser | null) {
  const sync = vi.fn(async () => ({ ok: true, message: '' }))
  const store = createAppStore()
  store.setState({
    user,
    online: true,
    pendingCount: 0,
    sync,
    refresh: vi.fn(async () => undefined),
  })
  render(
    <AppStoreProvider store={store}>
      <div />
    </AppStoreProvider>,
  )
  return sync
}

describe('auto-sync di AppStoreProvider', () => {
  it('berjalan sebagai auto-sync walau antrean kosong dan tidak ada penanda stale', async () => {
    const sync = renderProvider(OPERATOR)

    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1))
    expect(sync).toHaveBeenCalledWith({ auto: true })
  })

  it('tidak berjalan selama belum ada user yang login', async () => {
    const sync = renderProvider(null)

    // Give the mount effects time to run before asserting that nothing happened.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sync).not.toHaveBeenCalled()
  })
})
