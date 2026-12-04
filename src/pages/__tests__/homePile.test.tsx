/**
 * @vitest-environment jsdom
 */
/**
 * Home's stall pile: tapping a card goes straight to that stall's page, with no
 * interstitial in between.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Route, Routes, useParams } from 'react-router-dom'
import { MemoryRouter } from 'react-router-dom'
import type { VoucherRow } from '@imani/wallet-storage'

const ME = 'e'.repeat(64)
const STALL = 'a'.repeat(64)
const DAY = 86_400_000
const h = vi.hoisted(() => ({ rows: [] as VoucherRow[] }))

vi.mock('../../lib/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wallet')>()),
  listVouchers: async () => h.rows,
  listTransactions: async () => [],
  onWalletChanged: () => () => {},
}))
vi.mock('../../lib/branding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/branding')>()),
  merchantBranding: async () => ({ organizationName: 'Test Stall' }),
}))

const { MerchantsPage } = await import('../MerchantsPage')

function row(token_id: string, expiresInMs: number | undefined): VoucherRow {
  return {
    token_id,
    token: `cashuB-${token_id}`,
    amount: 250,
    face_value: 250,
    face_unit: 'EUR',
    face_decimals: 2,
    issuer_id: STALL,
    status: 'active',
    expires_at: expiresInMs === undefined ? undefined : Math.floor((Date.now() + expiresInMs) / 1000),
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
  }
}

function StallStub() {
  return <p>stall page {useParams().pk}</p>
}

const open = () =>
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<MerchantsPage pubkey={ME} />} />
        <Route path="/send" element={<p>send screen</p>} />
        <Route path="/merchants/:pk" element={<StallStub />} />
      </Routes>
    </MemoryRouter>,
  )

beforeEach(() => {
  localStorage.clear()
  h.rows = []
})
afterEach(cleanup)

describe('home pile', () => {
  it('a tapped stall opens its stall page directly', async () => {
    h.rows = [row('a', 30 * DAY), row('b', 30 * DAY)]
    open()
    expect(await screen.findByTestId('home-total-figure')).toBeTruthy()
    const card = (await screen.findAllByText('Test Stall'))[0].closest('button') as HTMLButtonElement
    fireEvent.click(card)
    expect(screen.getByText(`stall page ${STALL}`)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Pay with it/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Visit stall/ })).toBeNull()
  })
})
