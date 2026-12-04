/**
 * @vitest-environment jsdom
 *
 * The Transactions list in the Vouchers list's design (#724): Direction and Paid by controls,
 * a heading count that follows them, Card/Counter tags, and the shared empty state.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const processor = JSON.stringify({ form: 'processor', sale_total: 1000, face_decimals: 0, unit: 'XAF', nonce: 'n' })
const merchant = JSON.stringify({ form: 'merchant', sale_total: 1000, face_decimals: 0, unit: 'XAF', nonce: 'n', sig: 'ab'.repeat(32) })
let n = 0
function row(memo: string, type: string, direction: 'in' | 'out', warrant?: string) {
  n += 1
  return {
    id: `${type}:${memo}`,
    type,
    direction,
    amount: 1000,
    unit: 'XAF',
    decimals: 0,
    timestamp: Date.now() - n * 60_000,
    memo,
    voucherId: memo,
    ...(warrant ? { issuanceWarrant: warrant } : {}),
  }
}
const rows: Record<string, unknown>[] = []
vi.mock('../../lib/wallet', async (orig) => ({
  ...(await orig<typeof import('../../lib/wallet')>()),
  listTransactions: () => Promise.resolve(rows),
  onWalletChanged: () => () => {},
}))
vi.mock('../../lib/identity', async (orig) => ({
  ...(await orig<typeof import('../../lib/identity')>()),
  useIdentity: () => undefined,
}))

import { MerchantTransactionsPage } from '../MerchantRecordPages'

afterEach(cleanup)
function show(list: Record<string, unknown>[]) {
  rows.length = 0
  rows.push(...list)
  return render(
    <MemoryRouter>
      <MerchantTransactionsPage />
    </MemoryRouter>,
  )
}
const option = (g: string, name: RegExp) => within(screen.getByRole('radiogroup', { name: g })).getByRole('radio', { name })
const LIST = [
  row('card sale', 'issued', 'out', processor),
  row('counter sale', 'issued', 'out', merchant),
  row('old sale', 'issued', 'out'),
  row('came back', 'received', 'in'),
]

describe('Transactions list, aligned with Vouchers', () => {
  it('defaults both controls to All with counts', async () => {
    show(LIST)
    await waitFor(() => expect(screen.getByText('4 entries')).toBeTruthy())
    expect(option('Direction', /^All 4$/).getAttribute('aria-checked')).toBe('true')
    expect(option('Direction', /^Money in 1$/)).toBeTruthy()
    expect(option('Direction', /^Money out 3$/)).toBeTruthy()
    expect(option('Paid by', /^Card 1$/)).toBeTruthy()
    expect(option('Paid by', /^At the counter 1$/)).toBeTruthy()
  })

  it('filters the list and the heading together', async () => {
    show(LIST)
    await waitFor(() => expect(screen.getByText('4 entries')).toBeTruthy())
    fireEvent.click(option('Direction', /Money in/))
    await waitFor(() => expect(screen.getByText('1 entry')).toBeTruthy())
    expect(screen.queryByText(/card sale/)).toBeNull()
    expect(option('Paid by', /^All 1$/)).toBeTruthy()
    fireEvent.click(option('Paid by', /Card/))
    await waitFor(() => expect(screen.getByText('Nothing matches these filters.')).toBeTruthy())
    expect(screen.getByText('0 entries')).toBeTruthy()
  })

  it('tags sales with how they were paid, when known', async () => {
    show(LIST)
    await waitFor(() => expect(screen.getByText('4 entries')).toBeTruthy())
    const tagsOf = (memo: RegExp) =>
      Array.from(screen.getByText(memo).closest('a')!.querySelectorAll('[data-tag]')).map((e) => e.textContent)
    expect(tagsOf(/card sale/)).toEqual(['Card'])
    expect(tagsOf(/counter sale/)).toEqual(['Counter'])
    expect(tagsOf(/old sale/)).toEqual([])
    expect(tagsOf(/came back/)).toEqual([])
  })

  it('offers no Paid by control when no sale says how it was paid', async () => {
    show([row('old sale', 'issued', 'out'), row('came back', 'received', 'in')])
    await waitFor(() => expect(screen.getByText('2 entries')).toBeTruthy())
    expect(screen.getByRole('radiogroup', { name: 'Direction' })).toBeTruthy()
    expect(screen.queryByRole('radiogroup', { name: 'Paid by' })).toBeNull()
  })

  it('keeps the old empty state when there is no history at all', async () => {
    show([])
    await waitFor(() => expect(screen.getByText(/Nothing yet/)).toBeTruthy())
  })
})
