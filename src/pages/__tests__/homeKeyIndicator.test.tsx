/**
 * @vitest-environment jsdom
 */
/**
 * The key-backup icon left of the avatar stays exactly where it was on Home, and the balance
 * under the avatar lines up with the AVATAR's left edge (not the key icon's), measured live.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import { Header } from '../../components/ui/Header'
import { emptyProfile } from '../../lib/profile'

vi.mock('../../lib/keyBackupState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/keyBackupState')>()),
  useKeyBackupState: () => 'none',
}))
vi.mock('../../lib/merchant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/merchant')>()),
  isMerchantPubkey: () => Promise.resolve(false),
}))
vi.mock('../../components/ui/NotificationBell', () => ({ NotificationBell: () => null }))
vi.mock('../../lib/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wallet')>()),
  listVouchers: async () => [],
  listTransactions: async () => [],
  onWalletChanged: () => () => {},
}))

const { MerchantsPage } = await import('../MerchantsPage')

const ME = 'c'.repeat(64)
const me = { ...emptyProfile(ME), name: 'Song', nip05: 'song@imani.example' }

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const rect = (left: number) => ({ left, right: left, top: 0, bottom: 0, width: 0, height: 0, x: left, y: 0, toJSON: () => ({}) })

describe('home header with the balance', () => {
  it('keeps the key backup icon left of the avatar, and the balance aligned to the avatar', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // Header gutter 16px + key icon 14px + gap 4px: the avatar starts at 34px, Home's column at 20px.
      if (this.hasAttribute('data-header-avatar')) return rect(34) as DOMRect
      if (this.hasAttribute('data-home-total')) return rect(20 + Number.parseFloat(this.style.marginLeft || '0')) as DOMRect
      return rect(0) as DOMRect
    })
    render(
      <MemoryRouter>
        <Header profile={me as never} onLogout={() => {}} />
        <MerchantsPage pubkey={ME} />
      </MemoryRouter>,
    )
    const key = document.querySelector('[data-state="none"]') as HTMLElement
    expect(key).toBeTruthy()
    const avatar = document.querySelector('[data-header-avatar]') as HTMLElement
    // The icon is still the avatar link's previous sibling: not moved, not hidden.
    expect(avatar.previousElementSibling).toBe(key)
    await screen.findByTestId('home-total-figure')
    const wrap = document.querySelector('[data-home-total]') as HTMLElement
    await waitFor(() => expect(wrap.style.marginLeft).toBe('14px'))
  })
})
