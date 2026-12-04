/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { nip19 } from 'nostr-tools'

import { ProfilePage } from '../ProfilePage'
import { Header } from '../../components/ui/Header'
import { emptyProfile, type Profile } from '../../lib/profile'

/**
 * Profile "Option A" (profile-redesign.html): the QR card sits open under the
 * avatar, a handle pill under it copies the handle, a frosted Edit chip on the
 * banner goes to the edit page, and the about text is not shown at all.
 */

const qr = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('qrcode', () => ({
  default: {
    toDataURL: async (msg: string) => {
      qr.calls.push(msg)
      return 'data:image/png;base64,QR'
    },
  },
}))
vi.mock('../../lib/merchant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/merchant')>()),
  isMerchantPubkey: () => Promise.resolve(false),
}))
vi.mock('../../components/ui/NotificationBell', () => ({ NotificationBell: () => null }))
vi.mock('../../lib/keyBackupState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/keyBackupState')>()),
  useKeyBackupState: () => 'none',
}))

const PUBKEY = 'e'.repeat(64)
const NPUB = nip19.npubEncode(PUBKEY)
const ada: Profile = {
  ...emptyProfile(PUBKEY),
  displayName: 'Ada Lovelace',
  nip05: 'ada@imani.casa',
  about: 'Counting engines since 1843',
  banner: 'https://example.com/b.png',
  updatedAt: Date.now(),
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>
}

const draw = (profile: Profile) =>
  render(
    <MemoryRouter initialEntries={['/profile']}>
      <Header profile={profile} merchant={false} terminal={false} onLogout={() => {}} />
      <Routes>
        <Route path="/profile" element={<ProfilePage profile={profile} merchant={null} />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )

let writeText: ReturnType<typeof vi.fn>
beforeEach(() => {
  qr.calls = []
  writeText = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('profile, option A', () => {
  it('never renders the about text, even when it is set', () => {
    draw(ada)
    expect(document.body.textContent).not.toContain('Counting engines')
  })

  it('shows the QR open on the page, encoding the full NIP-05', async () => {
    draw(ada)
    const img = await screen.findByAltText('QR code for @ada')
    expect(img).toBeTruthy()
    expect(qr.calls).toContain('ada@imani.casa')
  })

  it('falls back to the npub when there is no handle', async () => {
    draw({ ...ada, nip05: undefined })
    await screen.findByAltText(/QR code/)
    expect(qr.calls).toContain(NPUB)
  })

  it('copies the handle from the pill and says Copied, briefly', async () => {
    draw(ada)
    const pill = screen.getByRole('button', { name: 'Copy handle @ada' })
    expect(pill.textContent).toContain('@ada')
    await act(async () => {
      fireEvent.click(pill)
    })
    expect(writeText).toHaveBeenCalledWith('ada@imani.casa')
    await waitFor(() => expect(screen.getByText('Copied')).toBeTruthy())
    await waitFor(() => expect(screen.queryByText('Copied')).toBeNull(), { timeout: 2500 })
  })

  it('Edit on the banner goes to the profile edit page', () => {
    draw(ada)
    fireEvent.click(screen.getByRole('link', { name: 'Edit profile' }))
    expect(screen.getByTestId('where').textContent).toBe('/settings/profile')
  })

  it('keeps the header key indicator', () => {
    draw(ada)
    expect(document.querySelector('[data-state="none"]')).not.toBeNull()
  })
})
