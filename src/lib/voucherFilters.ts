/**
 * The two filters on the merchant's Vouchers list: what kind of row it is, and how it was paid.
 *
 * ## Kind
 * `cashback` rows are Cashlinks; every other issuance row (`issued`) is a sold Voucher. See
 * `issuedVouchers` for why both live on the one list.
 *
 * ## Paid by, and why it is read rather than stored
 * The rail is `paymentRail` over the row's own issuance warrant, the same reading the voucher
 * screen uses: a `processor` warrant (or a `delegated` one carrying a processor reference) is a
 * card sale; any other present warrant is a sale the stall signed on its own device, i.e. at the
 * counter. A row with no warrant (issued before warrants shipped, or sold on a terminal, which
 * signs `none`) has an unknown rail. Those rows appear under "All" only, never guessed into a
 * bucket: printing "Counter" over them would invent a fact about money.
 */
import { paymentRail } from './issuedVoucher'
import { parseIssuanceWarrant } from './issuanceWarrant'
import type { WalletTransaction } from './transactions'

export type VoucherKind = 'voucher' | 'cashlink'
export type PaidBy = 'card' | 'counter'
export type TypeFilter = 'all' | VoucherKind
export type PaidFilter = 'all' | PaidBy
export interface VoucherFilters {
  type: TypeFilter
  paid: PaidFilter
}

export const DEFAULT_VOUCHER_FILTERS: VoucherFilters = { type: 'all', paid: 'all' }

/** Per stall, as the other per-stall preferences are. A UI choice only. */
export const VOUCHER_FILTERS_PREFIX = 'imani-wallet:voucher-filters:'

export function voucherKindOf(tx: WalletTransaction): VoucherKind {
  return tx.type === 'cashback' ? 'cashlink' : 'voucher'
}

/** `undefined` when the row does not say. See the module note. */
export function paidByOf(tx: WalletTransaction): PaidBy | undefined {
  const w = typeof tx.issuanceWarrant === 'string' ? tx.issuanceWarrant : undefined
  const rail = paymentRail(parseIssuanceWarrant(w))
  return rail.kind === 'unknown' ? undefined : rail.kind
}

const matchesType = (tx: WalletTransaction, t: TypeFilter) => t === 'all' || voucherKindOf(tx) === t
const matchesPaid = (tx: WalletTransaction, p: PaidFilter) => p === 'all' || paidByOf(tx) === p

export function filterVouchers<T extends WalletTransaction>(rows: readonly T[], f: VoucherFilters): T[] {
  return rows.filter((tx) => matchesType(tx, f.type) && matchesPaid(tx, f.paid))
}

/** What each segment would show, given the OTHER filter (and whatever already narrowed `rows`). */
export function segmentCounts(rows: readonly WalletTransaction[], f: VoucherFilters) {
  const byPaid = rows.filter((tx) => matchesPaid(tx, f.paid))
  const byType = rows.filter((tx) => matchesType(tx, f.type))
  return {
    type: {
      all: byPaid.length,
      voucher: byPaid.filter((tx) => matchesType(tx, 'voucher')).length,
      cashlink: byPaid.filter((tx) => matchesType(tx, 'cashlink')).length,
    },
    paid: {
      all: byType.length,
      card: byType.filter((tx) => matchesPaid(tx, 'card')).length,
      counter: byType.filter((tx) => matchesPaid(tx, 'counter')).length,
    },
  }
}

const TYPES: readonly TypeFilter[] = ['all', 'voucher', 'cashlink']
const PAIDS: readonly PaidFilter[] = ['all', 'card', 'counter']

export function loadVoucherFilters(stallPubkey: string | undefined): VoucherFilters {
  if (!stallPubkey) return DEFAULT_VOUCHER_FILTERS
  try {
    const raw = JSON.parse(localStorage.getItem(VOUCHER_FILTERS_PREFIX + stallPubkey) ?? 'null') as unknown
    if (!raw || typeof raw !== 'object') return DEFAULT_VOUCHER_FILTERS
    const r = raw as Record<string, unknown>
    return {
      type: TYPES.includes(r.type as TypeFilter) ? (r.type as TypeFilter) : 'all',
      paid: PAIDS.includes(r.paid as PaidFilter) ? (r.paid as PaidFilter) : 'all',
    }
  } catch {
    return DEFAULT_VOUCHER_FILTERS
  }
}

export function saveVoucherFilters(stallPubkey: string | undefined, f: VoucherFilters): void {
  if (!stallPubkey) return
  try {
    localStorage.setItem(VOUCHER_FILTERS_PREFIX + stallPubkey, JSON.stringify(f))
  } catch {
    // Storage unavailable: the filters reset to All next time, which is the safe side.
  }
}
