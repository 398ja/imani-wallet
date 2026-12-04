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

describe('when the waiting links were last checked', () => {
  const waiting = [
    row({ id: 'sell' }),
    row({ id: 'c1', type: 'cashback', amount: 400, expiresAt: NOW + 86_400_000 }),
  ]
  const show = (check: Parameters<typeof IssuanceReconciliation>[0]['cashlinkCheck'], transactions = waiting) =>
    render(<IssuanceReconciliation stallPubkey={STALL} now={NOW} transactions={transactions} cashlinkCheck={check} />)
  const note = () => screen.queryByTestId('cashlink-checked')?.textContent

  it('says how long ago the last complete check was', () => {
    show({ state: 'done', lastCheckedAt: NOW - 5 * 60_000 })
    expect(note()).toBe('Cashlink claims checked 5m ago.')
  })

  it('says a check is running, and when the last one was', () => {
    show({ state: 'checking', lastCheckedAt: NOW - 2 * 3_600_000 })
    expect(note()).toBe('Checking Cashlink claims… Last checked 2h ago.')
  })

  it('says a failed check failed, keeping the last good time', () => {
    show({ state: 'failed', lastCheckedAt: NOW - 3 * 86_400_000 })
    expect(note()).toBe('Could not check Cashlink claims just now. Last checked 3d ago.')
  })

  it('warns when it has never managed to check', () => {
    show({ state: 'failed', lastCheckedAt: undefined })
    expect(note()).toMatch(/recent claim may still show as waiting/)
  })

  it('says nothing about checking when no link is waiting', () => {
    show({ state: 'done', lastCheckedAt: NOW }, [
      row({ id: 'sell' }),
      row({ id: 'c1', type: 'cashback', amount: 400, cashbackStatus: 'Claimed' }),
    ])
    expect(note()).toBeUndefined()
  })
})
