/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

/**
 * C2B privacy on the stall's voucher screens: a voucher the stall sold or issued to a customer
 * must not name that customer anywhere the merchant reads it (vouchers list, voucher record, the
 * issuing transaction). The customer stays on the stored row: only the display is withheld.
 */

const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))

vi.mock('../../lib/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wallet')>()),
  getTransactionRow: async (id: string) => h.rows.find((r) => r.id === id) ?? null,
  listTransactions: async () => h.rows,
  onWalletChanged: () => () => {},
  recheckCashbackRowOnOpen: async () => {},
}))

vi.mock('../../lib/identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/identity')>()),
  useIdentity: (pubkey?: string) =>
    pubkey ? { name: 'Name of ' + pubkey.slice(0, 4), nip05: 'buyer@example.com' } : undefined,
  useIdentityState: (pubkey?: string) => ({
    identity: pubkey ? { name: 'Name of ' + pubkey.slice(0, 4), nip05: 'buyer@example.com' } : undefined,
    loading: false,
  }),
}))

const { IssuedCouponsPage, IssuedCouponPage } = await import('../MerchantRecordPages')
const { TransactionPage } = await import('../RecordDetailPages')
const { toTransaction, isStallSale } = await import('../../lib/transactions')

const STALL = 'a'.repeat(64)
const CUSTOMER = 'c'.repeat(64)

const SOLD = {
  id: 'issued:v1',
  txId: 'issued:v1',
  type: 'issued',
  direction: 'out',
  amount: 1000,
  unit: 'XAF',
  decimals: 0,
  timestamp: Date.now() - 1000,
  memo: 'Voucher v1',
  voucherId: 'v1',
  expiresAt: Date.now() + 30 * 86_400_000,
  counterparty: CUSTOMER,
}

const leaksNothing = () => {
  expect(screen.queryByText(/Name of cccc/)).toBeNull()
  expect(document.body.textContent).not.toContain('buyer@example.com')
  expect(document.body.textContent).not.toMatch(/cccccc/)
  expect(document.body.textContent).not.toMatch(/npub1/)
}

afterEach(() => cleanup())

describe('voucher buyer privacy on the stall', () => {
  it('keeps the buyer on the stored voucher record', () => {
    const tx = toTransaction(SOLD as never)
    expect(tx.counterparty).toBe(CUSTOMER)
    expect(isStallSale(tx)).toBe(true)
  })

  it('does not name the buyer on the vouchers list', async () => {
    h.rows = [SOLD]
    render(
      <MemoryRouter>
        <IssuedCouponsPage stallPubkey={STALL} />
      </MemoryRouter>,
    )
    await screen.findByText('Voucher v1')
    leaksNothing()
  })

  it('does not name the buyer on the voucher record', async () => {
    h.rows = [SOLD]
    render(
      <MemoryRouter initialEntries={['/merchant/coupon/v1']}>
        <Routes>
          <Route path="/merchant/coupon/:voucherId" element={<IssuedCouponPage pubkey={STALL} />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Voucher id')
    expect(screen.queryByText('Customer')).toBeNull()
    leaksNothing()
  })

  it('does not name the buyer on the transaction that issued the voucher', async () => {
    h.rows = [SOLD]
    render(
      <MemoryRouter initialEntries={[`/transaction/${encodeURIComponent(SOLD.id)}`]}>
        <Routes>
          <Route path="/transaction/:id" element={<TransactionPage pubkey={STALL} trading />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Transaction id')
    leaksNothing()
  })
})
