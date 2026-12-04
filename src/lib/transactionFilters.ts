/**
 * The Direction and Paid by filters on the merchant's Transactions list, the Vouchers list's
 * design (#724) applied to movements.
 *
 * Paid by is read the way the Vouchers list reads it (`paidByOf`, the row's own issuance
 * warrant) and ONLY for sales (`isVoucherIssuance`): a warrant has nothing to say about a
 * redemption or a send. A folded entry has a rail only when every part agrees. Anything else is
 * unknown and appears under "All" only, never guessed into a bucket.
 */
import type { HistoryEntry } from './historyGroups'
import { isVoucherIssuance } from './transactions'
import { paidByOf, type PaidBy, type PaidFilter } from './voucherFilters'

export type DirectionFilter = 'all' | 'in' | 'out'
export interface TransactionFilters {
  direction: DirectionFilter
  paid: PaidFilter
}
export const DEFAULT_TRANSACTION_FILTERS: TransactionFilters = { direction: 'all', paid: 'all' }

export function entryDirection(entry: HistoryEntry): 'in' | 'out' {
  const d = entry.kind === 'single' ? entry.tx.direction : entry.direction
  return d === 'out' ? 'out' : 'in'
}

export function entryPaidBy(entry: HistoryEntry): PaidBy | undefined {
  const parts = entry.kind === 'single' ? [entry.tx] : entry.parts
  let rail: PaidBy | undefined
  for (const tx of parts) {
    const r = isVoucherIssuance(tx) ? paidByOf(tx) : undefined
    if (!r || (rail && rail !== r)) return undefined
    rail = r
  }
  return rail
}

const byDirection = (e: HistoryEntry, d: DirectionFilter) => d === 'all' || entryDirection(e) === d
const byPaid = (e: HistoryEntry, p: PaidFilter) => p === 'all' || entryPaidBy(e) === p

export function filterEntries(entries: readonly HistoryEntry[], f: TransactionFilters): HistoryEntry[] {
  return entries.filter((e) => byDirection(e, f.direction) && byPaid(e, f.paid))
}

/** What each segment would show, given the OTHER filter. */
export function entryCounts(entries: readonly HistoryEntry[], f: TransactionFilters) {
  const paidOk = entries.filter((e) => byPaid(e, f.paid))
  const dirOk = entries.filter((e) => byDirection(e, f.direction))
  return {
    direction: {
      all: paidOk.length,
      in: paidOk.filter((e) => byDirection(e, 'in')).length,
      out: paidOk.filter((e) => byDirection(e, 'out')).length,
    },
    paid: {
      all: dirOk.length,
      card: dirOk.filter((e) => byPaid(e, 'card')).length,
      counter: dirOk.filter((e) => byPaid(e, 'counter')).length,
    },
  }
}
