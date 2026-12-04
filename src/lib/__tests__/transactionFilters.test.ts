import { describe, expect, it } from 'vitest'
import type { WalletTransaction } from '../transactions'
import type { HistoryEntry } from '../historyGroups'
import { entryDirection, entryPaidBy, filterEntries, entryCounts, DEFAULT_TRANSACTION_FILTERS } from '../transactionFilters'

const processor = JSON.stringify({ form: 'processor', sale_total: 1, face_decimals: 0, unit: 'XAF', nonce: 'n' })
const merchant = JSON.stringify({ form: 'merchant', sale_total: 1, face_decimals: 0, unit: 'XAF', nonce: 'n', sig: 'ab' })
const tx = (id: string, type: string, direction: 'in' | 'out', issuanceWarrant?: string) =>
  ({ id, type, direction, amount: 1, at: 1, voucherId: id, issuanceWarrant }) as unknown as WalletTransaction
const single = (t: WalletTransaction): HistoryEntry => ({ kind: 'single', tx: t })
const bundle = (id: string, parts: WalletTransaction[]) =>
  ({ kind: 'bundle', id, parts, direction: parts[0].direction, amount: parts.length, at: 1 }) as unknown as HistoryEntry

const card = single(tx('card', 'issued', 'out', processor))
const counter = single(tx('counter', 'issued', 'out', merchant))
const oldSale = single(tx('old', 'issued', 'out'))
const redeemed = single(tx('in', 'received', 'in', processor)) // a warrant on a non-sale row says nothing
const mixed = bundle('mix', [tx('a', 'issued', 'out', processor), tx('b', 'issued', 'out', merchant)])
const cards = bundle('cards', [tx('c', 'issued', 'out', processor), tx('d', 'issued', 'out', processor)])
const all = [card, counter, oldSale, redeemed, mixed, cards]
const keys = (es: HistoryEntry[]) => es.map((e) => (e.kind === 'single' ? e.tx.id : e.id))

describe('transaction filters', () => {
  it('reads direction and payment from existing fields, sales only', () => {
    expect(entryDirection(redeemed)).toBe('in')
    expect(entryDirection(cards)).toBe('out')
    expect(entryPaidBy(card)).toBe('card')
    expect(entryPaidBy(counter)).toBe('counter')
    expect(entryPaidBy(oldSale)).toBeUndefined()
    expect(entryPaidBy(redeemed)).toBeUndefined()
    expect(entryPaidBy(mixed)).toBeUndefined()
    expect(entryPaidBy(cards)).toBe('card')
  })

  it('defaults to All and All', () => {
    expect(DEFAULT_TRANSACTION_FILTERS).toEqual({ direction: 'all', paid: 'all' })
    expect(keys(filterEntries(all, DEFAULT_TRANSACTION_FILTERS))).toEqual(keys(all))
  })

  it('filters and counts each axis given the other', () => {
    expect(keys(filterEntries(all, { direction: 'in', paid: 'all' }))).toEqual(['in'])
    expect(keys(filterEntries(all, { direction: 'all', paid: 'card' }))).toEqual(['card', 'cards'])
    expect(entryCounts(all, { direction: 'all', paid: 'card' })).toEqual({
      direction: { all: 2, in: 0, out: 2 },
      paid: { all: 6, card: 2, counter: 1 },
    })
  })
})
