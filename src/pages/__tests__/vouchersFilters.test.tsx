/**
 * @vitest-environment jsdom
 *
 * Option A on the Vouchers list: a "Type" and a "Paid by" segmented control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const DAY = 86_400_000
const STALL = 'a'.repeat(64)
const processor = JSON.stringify({ form: 'processor', sale_total: 1000, face_decimals: 0, unit: 'XAF', nonce: 'n' })
const merchant = JSON.stringify({ form: 'merchant', sale_total: 1000, face_decimals: 0, unit: 'XAF', nonce: 'n', sig: 'ab'.repeat(32) })

function row(id: string, type: 'issued' | 'cashback', warrant?: string, inDays = 30) {
  return {
    id: `${type}:${id}`,
    type,
    direction: 'out',
    amount: 1000,
    unit: 'XAF',
    decimals: 0,
    timestamp: Date.now() - DAY,
    memo: `Row ${id}`,
    voucherId: id,
    expiresAt: Date.now() + inDays * DAY,
    ...(type === 'cashback' ? { cashbackId: `cb-${id}` } : {}),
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
vi.mock('../../lib/tillSalesNet', () => ({ collectTillSalesForOwner: () => Promise.resolve() }))
vi.mock('../../lib/cashbackVouchers', async (orig) => ({
  ...(await orig<typeof import('../../lib/cashbackVouchers')>()),
  checkCashlinks: () => Promise.resolve(),
  refreshCashbackClaims: () => Promise.resolve(),
}))

import { IssuedCouponsPage } from '../MerchantRecordPages'
import { VOUCHER_FILTERS_PREFIX } from '../../lib/voucherFilters'

const ALL = [
  row('vcard', 'issued', processor),
  row('vcounter', 'issued', merchant),
  row('vold', 'issued'),
  row('ccounter', 'cashback', merchant),
  row('gone', 'issued', processor, -3),
]

function show(list = ALL) {
  rows.length = 0
  rows.push(...list)
  return render(
    <MemoryRouter>
      <IssuedCouponsPage stallPubkey={STALL} />
    </MemoryRouter>,
  )
}
const group = (name: string) => screen.getByRole('radiogroup', { name })
const option = (g: string, name: RegExp) => within(group(g)).getByRole('radio', { name })

beforeEach(() => localStorage.clear())
afterEach(cleanup)

describe('Vouchers list filters', () => {
  it('defaults both to All, with counts that respect the expired switch', async () => {
    show()
    await waitFor(() => expect(screen.getByText('4 vouchers still valid')).toBeTruthy())
    expect(option('Type', /^All 4$/).getAttribute('aria-checked')).toBe('true')
    expect(option('Type', /^Vouchers 3$/)).toBeTruthy()
    expect(option('Type', /^Cashlinks 1$/)).toBeTruthy()
    expect(option('Paid by', /^All 4$/).getAttribute('aria-checked')).toBe('true')
    expect(option('Paid by', /^Card 1$/)).toBeTruthy()
    expect(option('Paid by', /^At the counter 2$/)).toBeTruthy()
    fireEvent.click(screen.getByRole('switch', { name: /Include expired/ }))
    await waitFor(() => expect(option('Paid by', /^Card 2$/)).toBeTruthy())
  })

  it('filters the list, the heading count and the other control', async () => {
    show()
    await waitFor(() => expect(screen.getByText('Row vold')).toBeTruthy())
    fireEvent.click(option('Paid by', /At the counter/))
    await waitFor(() => expect(screen.getByText('2 vouchers still valid')).toBeTruthy())
    expect(screen.queryByText('Row vcard')).toBeNull()
    // Unknown payment only under All.
    expect(screen.queryByText('Row vold')).toBeNull()
    expect(option('Type', /^Vouchers 1$/)).toBeTruthy()
    expect(option('Type', /^Cashlinks 1$/)).toBeTruthy()
    fireEvent.click(option('Type', /Cashlinks/))
    await waitFor(() => expect(screen.getByText('1 voucher still valid')).toBeTruthy())
    expect(screen.getByText('Row ccounter')).toBeTruthy()
  })

  it('shows a friendly empty state when nothing matches', async () => {
    show()
    await waitFor(() => expect(screen.getByText('Row vold')).toBeTruthy())
    fireEvent.click(option('Type', /Cashlinks/))
    fireEvent.click(option('Paid by', /Card/))
    await waitFor(() => expect(screen.getByText('Nothing matches these filters.')).toBeTruthy())
  })

  it('is keyboard operable with arrow keys', async () => {
    show()
    await waitFor(() => expect(screen.getByText('Row vold')).toBeTruthy())
    const all = option('Type', /^All/)
    expect(all.getAttribute('tabindex')).toBe('0')
    expect(option('Type', /Vouchers/).getAttribute('tabindex')).toBe('-1')
    fireEvent.keyDown(all, { key: 'ArrowRight' })
    await waitFor(() => expect(option('Type', /Vouchers/).getAttribute('aria-checked')).toBe('true'))
    fireEvent.keyDown(option('Type', /Vouchers/), { key: 'ArrowLeft' })
    await waitFor(() => expect(option('Type', /^All/).getAttribute('aria-checked')).toBe('true'))
  })

  it('remembers the choice per stall', async () => {
    show()
    await waitFor(() => expect(screen.getByText('Row vold')).toBeTruthy())
    fireEvent.click(option('Type', /Cashlinks/))
    expect(JSON.parse(localStorage.getItem(VOUCHER_FILTERS_PREFIX + STALL)!)).toEqual({ type: 'cashlink', paid: 'all' })
    cleanup()
    show()
    await waitFor(() => expect(screen.getByText('1 voucher still valid')).toBeTruthy())
    expect(option('Type', /Cashlinks/).getAttribute('aria-checked')).toBe('true')
  })

  it('tags each row with its kind and, when known, how it was paid', async () => {
    show()
    await waitFor(() => expect(screen.getByText('Row vold')).toBeTruthy())
    const tagsOf = (memo: string) =>
      Array.from(screen.getByText(memo).closest('a')!.querySelectorAll('[data-tag]')).map((e) => e.textContent)
    expect(tagsOf('Row vcard')).toEqual(['Voucher', 'Card'])
    expect(tagsOf('Row vcounter')).toEqual(['Voucher', 'Counter'])
    expect(tagsOf('Row vold')).toEqual(['Voucher'])
    expect(tagsOf('Row ccounter')).toEqual(['Cashlink', 'Counter'])
  })
})
