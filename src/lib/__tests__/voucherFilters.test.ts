/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { WalletTransaction } from '../transactions'
import {
  DEFAULT_VOUCHER_FILTERS,
  VOUCHER_FILTERS_PREFIX,
  filterVouchers,
  loadVoucherFilters,
  paidByOf,
  saveVoucherFilters,
  segmentCounts,
  voucherKindOf,
} from '../voucherFilters'

const processor = JSON.stringify({ form: 'processor', sale_total: 1, face_decimals: 0, unit: 'XAF', nonce: 'n' })
const merchant = JSON.stringify({ form: 'merchant', sale_total: 1, face_decimals: 0, unit: 'XAF', nonce: 'n', sig: 'ab' })

function row(id: string, type: string, issuanceWarrant?: string): WalletTransaction {
  return { id, type, direction: 'out', amount: 1, at: 1, voucherId: id, issuanceWarrant } as unknown as WalletTransaction
}

const rows = [
  row('v-card', 'issued', processor),
  row('v-counter', 'issued', merchant),
  row('v-old', 'issued'),
  row('c-counter', 'cashback', merchant),
  row('c-old', 'cashback'),
]
const ids = (r: WalletTransaction[]) => r.map((t) => t.id)

describe('voucher filters', () => {
  beforeEach(() => localStorage.clear())

  it('classifies kind and payment from existing fields', () => {
    expect(voucherKindOf(rows[0])).toBe('voucher')
    expect(voucherKindOf(rows[3])).toBe('cashlink')
    expect(paidByOf(rows[0])).toBe('card')
    expect(paidByOf(rows[1])).toBe('counter')
    expect(paidByOf(rows[2])).toBeUndefined()
  })

  it('defaults to All and All, which keeps everything', () => {
    expect(DEFAULT_VOUCHER_FILTERS).toEqual({ type: 'all', paid: 'all' })
    expect(ids(filterVouchers(rows, DEFAULT_VOUCHER_FILTERS))).toEqual(ids(rows))
  })

  it('filters by type and by payment, unknown payment only under All', () => {
    expect(ids(filterVouchers(rows, { type: 'cashlink', paid: 'all' }))).toEqual(['c-counter', 'c-old'])
    expect(ids(filterVouchers(rows, { type: 'all', paid: 'counter' }))).toEqual(['v-counter', 'c-counter'])
    expect(ids(filterVouchers(rows, { type: 'voucher', paid: 'card' }))).toEqual(['v-card'])
    expect(filterVouchers(rows, { type: 'cashlink', paid: 'card' })).toEqual([])
  })

  it('counts each segment given the other filter', () => {
    expect(segmentCounts(rows, { type: 'all', paid: 'all' })).toEqual({
      type: { all: 5, voucher: 3, cashlink: 2 },
      paid: { all: 5, card: 1, counter: 2 },
    })
    expect(segmentCounts(rows, { type: 'cashlink', paid: 'counter' })).toEqual({
      type: { all: 2, voucher: 1, cashlink: 1 },
      paid: { all: 2, card: 0, counter: 1 },
    })
  })

  it('remembers the choice per stall and ignores junk', () => {
    expect(loadVoucherFilters('s1')).toEqual(DEFAULT_VOUCHER_FILTERS)
    saveVoucherFilters('s1', { type: 'cashlink', paid: 'card' })
    expect(loadVoucherFilters('s1')).toEqual({ type: 'cashlink', paid: 'card' })
    expect(loadVoucherFilters('s2')).toEqual(DEFAULT_VOUCHER_FILTERS)
    localStorage.setItem(VOUCHER_FILTERS_PREFIX + 's3', '{"type":"bogus"')
    expect(loadVoucherFilters('s3')).toEqual(DEFAULT_VOUCHER_FILTERS)
    localStorage.setItem(VOUCHER_FILTERS_PREFIX + 's4', '{"type":"bogus","paid":"card"}')
    expect(loadVoucherFilters('s4')).toEqual({ type: 'all', paid: 'card' })
    expect(loadVoucherFilters(undefined)).toEqual(DEFAULT_VOUCHER_FILTERS)
  })
})
