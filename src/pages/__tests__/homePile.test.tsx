/**
 * @vitest-environment jsdom
 */
/**
 * Home's stall pile: tapping a card lifts it and offers Pay with it and Visit stall, and
 * nothing else (no voucher list; that lives on the stall's page).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Route, Routes } from 'react-router-dom'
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

const open = () =>
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<MerchantsPage pubkey={ME} />} />
        <Route path="/send" element={<p>send screen</p>} />
        <Route path="/merchants/:pk" element={<p>stall page</p>} />
      </Routes>
    </MemoryRouter>,
  )

beforeEach(() => {
  localStorage.clear()
  h.rows = []
})
afterEach(cleanup)

describe('home pile', () => {
  it('lifts a tapped stall and offers only Pay with it and Visit stall', async () => {
    h.rows = [row('a', 30 * DAY), row('b', 30 * DAY)]
    open()
    const card = (await screen.findAllByText('Test Stall'))[0].closest('button') as HTMLButtonElement
    fireEvent.click(card)
    expect(card.getAttribute('aria-expanded')).toBe('true')
    // The balance steps aside while a stall is lifted.
    expect(screen.queryByText('Total balance')).toBeNull()
    expect(screen.getByRole('button', { name: /Pay with it/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Visit stall/ })).toBeTruthy()
    expect(screen.queryByRole('list')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))
    expect(screen.getByText('Total balance')).toBeTruthy()
  })

  it('Pay with it opens Send from that stall', async () => {
    h.rows = [row('a', 30 * DAY)]
    open()
    fireEvent.click((await screen.findAllByText('Test Stall'))[0].closest('button') as HTMLButtonElement)
    fireEvent.click(screen.getByRole('button', { name: /Pay with it/ }))
    expect(screen.getByText('send screen')).toBeTruthy()
  })

  it('Visit stall opens the stall page', async () => {
    h.rows = [row('a', 30 * DAY)]
    open()
    fireEvent.click((await screen.findAllByText('Test Stall'))[0].closest('button') as HTMLButtonElement)
    fireEvent.click(screen.getByRole('button', { name: /Visit stall/ }))
    expect(screen.getByText('stall page')).toBeTruthy()
  })
})
