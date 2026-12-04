/**
 * @vitest-environment jsdom
 *
 * The customer's Transactions list in the merchant list's design (#725): a Direction control
 * (no Paid by: a customer's rows never record the rail), a heading count that follows it, and
 * the shared empty state. A send to the coupon's issuing stall is money out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const STALL = 'ab'.repeat(32)
let n = 0
function row(memo: string, type: string, extra: Record<string, unknown> = {}) {
  n += 1
  return {
    id: `${type}:${memo}`,
    type,
    direction: 'in',
    amount: 1000,
    unit: 'XAF',
    decimals: 0,
    timestamp: Date.now() - n * 60_000,
    memo,
    voucherId: memo,
    ...extra,
  }
}
const rows: Record<string, unknown>[] = []
vi.mock('../../lib/wallet', async (orig) => {
  const { toTransaction } = await import('../../lib/transactions')
  return {
    ...(await orig<typeof import('../../lib/wallet')>()),
    transactionsWith: () => Promise.resolve(rows.map((r) => toTransaction(r as never))),
    onWalletChanged: () => () => {},
  }
})
vi.mock('../../lib/identity', async (orig) => ({
  ...(await orig<typeof import('../../lib/identity')>()),
  useIdentity: () => undefined,
}))

import { TransactionsPage } from '../RecordListPages'

afterEach(cleanup)
function show(list: Record<string, unknown>[]) {
  rows.length = 0
  rows.push(...list)
  return render(
    <MemoryRouter initialEntries={[`/merchants/${STALL}/transactions`]}>
      <Routes>
        <Route path="/merchants/:pubkey/transactions" element={<TransactionsPage />} />
      </Routes>
    </MemoryRouter>,
  )
}
const option = (name: RegExp) =>
  within(screen.getByRole('radiogroup', { name: 'Direction' })).getByRole('radio', { name })
const LIST = [
  row('got it', 'received'),
  row('paid it', 'payment'),
  row('to the stall', 'sent', { counterparty: STALL, merchantId: STALL }),
]

describe('customer Transactions list, aligned with the merchant list', () => {
  it('defaults Direction to All with counts, and offers no Paid by', async () => {
    show(LIST)
    await waitFor(() => expect(screen.getByText('3 entries')).toBeTruthy())
    expect(option(/^All 3$/).getAttribute('aria-checked')).toBe('true')
    expect(option(/^Money in 1$/)).toBeTruthy()
    expect(option(/^Money out 2$/)).toBeTruthy()
    expect(screen.queryByRole('radiogroup', { name: 'Paid by' })).toBeNull()
  })

  it('filters the list and the heading together; Money out includes a send to the stall', async () => {
    show(LIST)
    await waitFor(() => expect(screen.getByText('3 entries')).toBeTruthy())
    fireEvent.click(option(/Money out/))
    await waitFor(() => expect(screen.getByText('2 entries')).toBeTruthy())
    expect(screen.queryByText(/got it/)).toBeNull()
    expect(screen.getByText(/to the stall/)).toBeTruthy()
    fireEvent.click(option(/Money in/))
    await waitFor(() => expect(screen.getByText('1 entry')).toBeTruthy())
    expect(screen.getByText(/got it/)).toBeTruthy()
  })

  it('shows the shared empty line when a direction has nothing', async () => {
    show([row('got it', 'received')])
    await waitFor(() => expect(screen.getByText('1 entry')).toBeTruthy())
    fireEvent.click(option(/Money out/))
    await waitFor(() => expect(screen.getByText('Nothing matches these filters.')).toBeTruthy())
    expect(screen.getByText('0 entries')).toBeTruthy()
  })

  it('keeps the old empty state and no controls when there is no history', async () => {
    show([])
    await waitFor(() => expect(screen.getByText(/Nothing yet/)).toBeTruthy())
    expect(screen.queryByRole('radiogroup')).toBeNull()
  })
})
