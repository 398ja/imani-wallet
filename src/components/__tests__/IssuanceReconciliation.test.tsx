/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

import { IssuanceReconciliation } from '../IssuanceReconciliation'
import type { WalletTransaction } from '../../lib/transactions'

const STALL = 'a'.repeat(64)
const NOW = 1_800_000_000_000

const row = (over: Partial<WalletTransaction> & { id: string }): WalletTransaction =>
  ({
    type: 'issued',
    direction: 'out',
    at: NOW - 86_400_000,
    amount: 1000,
    unit: 'EUR',
    decimals: 2,
    ...over,
  }) as WalletTransaction

afterEach(cleanup)

describe('the Cashlink breakdown on the ledger', () => {
  it('adds the lines up to the total, with the same Issued figure as the Dashboard', () => {
    render(
      <IssuanceReconciliation
        stallPubkey={STALL}
        now={NOW}
        transactions={[
          row({ id: 'sell', amount: 23_435 }),
          row({ id: 'c1', type: 'cashback', amount: 800, cashbackStatus: 'Claimed' }),
          row({ id: 'c2', type: 'cashback', amount: 400, expiresAt: NOW + 86_400_000 }),
          row({ id: 'c3', type: 'cashback', amount: 200, expiresAt: NOW + 86_400_000 }),
          row({ id: 'c4', type: 'cashback', amount: 300, cashbackStatus: 'Expired' }),
        ]}
      />,
    )

    expect(screen.getByText('Issued').parentElement?.textContent).toMatch(/242\.35/)
    expect(screen.getByText('Cashlinks waiting to be claimed').parentElement?.textContent).toMatch(/6\.00/)
    expect(screen.getByText('2 links. Counted as issued when claimed.')).toBeTruthy()
    expect(screen.getByText('Cashlinks expired or withdrawn').parentElement?.textContent).toMatch(/3\.00/)
    expect(screen.getByText('Total').parentElement?.textContent).toMatch(/251\.35/)
    // Nothing parked, so no line for it.
    expect(screen.queryByText('Cashlinks that need a check')).toBeNull()
  })

  it('shows no breakdown for a stall that has made no Cashlinks', () => {
    render(<IssuanceReconciliation stallPubkey={STALL} now={NOW} transactions={[row({ id: 'sell' })]} />)
    expect(screen.queryByText('Total')).toBeNull()
  })
})
