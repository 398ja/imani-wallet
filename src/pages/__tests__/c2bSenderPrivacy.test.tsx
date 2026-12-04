/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

/**
 * C2B privacy: a stall reading a payment a customer made to it (its own voucher coming back)
 * must not see who the customer is. C2C and B2C rows keep naming the sender. The sender stays on
 * the stored row in every case: only the display is withheld.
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
  useIdentity: (pubkey: string) => (pubkey ? { name: 'Name of ' + pubkey.slice(0, 4) } : undefined),
  useIdentityState: (pubkey?: string) => ({
    identity: pubkey ? { name: 'Name of ' + pubkey.slice(0, 4) } : undefined,
    loading: false,
  }),
}))

const { TransactionPage } = await import('../RecordDetailPages')
const { toTransaction, isC2B } = await import('../../lib/transactions')

const STALL = 'a'.repeat(64)
const CUSTOMER = 'c'.repeat(64)
const FRIEND = 'f'.repeat(64)
const OTHER_STALL = 'b'.repeat(64)

const row = (id: string, extra: Record<string, unknown>) => ({
  id, txId: id, type: 'received', timestamp: 1_000, amount: 300, unit: 'EUR', decimals: 2, ...extra,
})
// Customer pays the stall with the stall's own voucher.
const C2B = row('received:c2b', { merchantId: STALL, counterparty: CUSTOMER })
// A friend passes a customer another stall's voucher.
const C2C = row('received:c2c', { merchantId: OTHER_STALL, counterparty: FRIEND })
// A stall sends a customer its voucher.
const B2C = row('received:b2c', { merchantId: OTHER_STALL, counterparty: OTHER_STALL })

const open = (id: string, pubkey: string, trading: boolean) =>
  render(
    <MemoryRouter initialEntries={[`/transaction/${encodeURIComponent(id)}`]}>
      <Routes>
        <Route path="/transaction/:id" element={<TransactionPage pubkey={pubkey} trading={trading} />} />
      </Routes>
    </MemoryRouter>,
  )

afterEach(() => cleanup())

describe('c2b sender privacy', () => {
  it('classifies only a stall receiving its own voucher as c2b', () => {
    expect(isC2B(toTransaction(C2B as never), STALL)).toBe(true)
    expect(isC2B(toTransaction(C2C as never), CUSTOMER)).toBe(false)
    expect(isC2B(toTransaction(B2C as never), CUSTOMER)).toBe(false)
    expect(isC2B(toTransaction(C2B as never), undefined)).toBe(false)
  })

  it('keeps the sender on the stored c2b record', () => {
    expect(toTransaction(C2B as never).counterparty).toBe(CUSTOMER)
  })

  it('does not render the customer on the stall view of a c2b payment', async () => {
    h.rows = [C2B]
    open(C2B.id, STALL, true)
    await screen.findByText('Transaction id')
    expect(screen.queryByText(/Name of cccc/)).toBeNull()
    expect(document.body.textContent).not.toContain(CUSTOMER)
    expect(document.body.textContent).not.toMatch(/cccccc/)
  })

  it('still names the sender of a c2c payment', async () => {
    h.rows = [C2C]
    open(C2C.id, CUSTOMER, false)
    await screen.findByText('Transaction id')
    expect(screen.getAllByText(/Name of ffff/).length).toBeGreaterThan(0)
  })

  it('still names the stall on a b2c payment', async () => {
    h.rows = [B2C]
    open(B2C.id, CUSTOMER, false)
    await screen.findByText('Transaction id')
    expect(screen.getAllByText(/Name of bbbb/).length).toBeGreaterThan(0)
  })
})
