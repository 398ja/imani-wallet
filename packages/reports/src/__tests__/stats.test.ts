import { describe, it, expect } from 'vitest'

import {
  merchantStats,
  expiringSoon,
  outstandingLiability,
  cashlinkState,
  issuedAt,
  issuedRows,
} from '../stats.js'
import type { ReportTransaction as WalletTransaction } from '../types.js'

const ME = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const DAY = 86_400_000
const NOW = 1_786_000_000_000

const tx = (over: Partial<WalletTransaction> & { id: string }): WalletTransaction => ({
  type: 'issued',
  direction: 'out',
  at: NOW,
  amount: 500,
  unit: 'EUR',
  decimals: 2,
  ...over,
})

const issued = (over: Partial<WalletTransaction> & { id: string }) =>
  tx({ type: 'issued', direction: 'out', ...over })

/** An incoming row issued by us — one of our coupons coming home. */
const returned = (over: Partial<WalletTransaction> & { id: string }) =>
  tx({ type: 'received', direction: 'in', merchantId: ME, ...over })

const opts = { pubkey: ME, unit: 'EUR', decimals: 2, from: NOW - 30 * DAY, now: NOW }

describe('merchantStats', () => {
  it('counts and totals what was issued', () => {
    const stats = merchantStats([issued({ id: '1' }), issued({ id: '2', amount: 250 })], opts)
    expect(stats.issuedCount).toBe(2)
    expect(stats.issuedValue).toBe(750)
  })

  it('counts only OUR vouchers coming back as redemptions', () => {
    // A merchant is also a customer. Coupons received from another merchant are
    // incoming rows too, and counting them would inflate the rate with money
    // that has nothing to do with this merchant's own issuance.
    const stats = merchantStats(
      [
        issued({ id: '1' }),
        returned({ id: '2' }),
        tx({ id: '3', type: 'received', direction: 'in', merchantId: OTHER }),
      ],
      opts,
    )
    expect(stats.redeemedCount).toBe(1)
    expect(stats.redeemedValue).toBe(500)
  })

  it('matches the issuer case-insensitively', () => {
    const stats = merchantStats([returned({ id: '1', merchantId: ME.toUpperCase() })], opts)
    expect(stats.redeemedCount).toBe(1)
  })

  it('rates by value, not by headcount', () => {
    // Two coupons out worth 750, one back worth 250. A third of the money has
    // been claimed — a count would say half, and a merchant asking how much of
    // what they put out has come back is asking about the money.
    const stats = merchantStats(
      [issued({ id: '1' }), issued({ id: '2', amount: 250 }), returned({ id: '3', amount: 250 })],
      opts,
    )
    expect(stats.redemptionRate).toBeCloseTo(250 / 750)
  })

  it('reports a redemption rate, and 0 rather than NaN when nothing was issued', () => {
    expect(merchantStats([issued({ id: '1' }), returned({ id: '2' })], opts).redemptionRate).toBe(1)
    expect(merchantStats([], opts).redemptionRate).toBe(0)
  })

  it('excludes other currencies from the totals and says how many', () => {
    // Adding XAF to EUR would be a confident lie; dropping it silently would be
    // a quieter one.
    const stats = merchantStats(
      [issued({ id: '1' }), issued({ id: '2', unit: 'XAF', decimals: 0, amount: 2500 })],
      opts,
    )
    expect(stats.issuedCount).toBe(1)
    expect(stats.issuedValue).toBe(500)
    expect(stats.otherCurrencyCount).toBe(1)
  })

  it('totals the value of EVERY voucher issued, whatever the range, in the issuance currency', () => {
    // The dashboard's overall total: not a question about a window, and never mixing currencies.
    const stats = merchantStats(
      [
        issued({ id: 'old', at: NOW - 400 * DAY, amount: 1000 }),
        issued({ id: 'new', amount: 250 }),
        issued({ id: 'xaf', unit: 'XAF', decimals: 0, amount: 9000 }),
        returned({ id: 'back', amount: 250 }),
      ],
      opts,
    )
    expect(stats.issuedValue).toBe(250)
    expect(stats.totalIssuedValue).toBe(1250)
  })

  it('ignores rows outside the range', () => {
    const stats = merchantStats([issued({ id: 'old', at: NOW - 60 * DAY }), issued({ id: 'new' })], opts)
    expect(stats.issuedCount).toBe(1)
  })

  it('splits still-valid from expired over ALL issued vouchers, not just the range', () => {
    // "How many of mine are still out there" is not a question about a window.
    const stats = merchantStats(
      [
        issued({ id: 'live', at: NOW - 60 * DAY, expiresAt: NOW + DAY }),
        issued({ id: 'dead', at: NOW - 60 * DAY, expiresAt: NOW - DAY }),
      ],
      opts,
    )
    expect(stats.active).toBe(1)
    expect(stats.expired).toBe(1)
  })

  it('never reports a negative count of live vouchers', () => {
    const stats = merchantStats([returned({ id: '1' })], opts)
    expect(stats.active).toBe(0)
  })

  it('zero-fills the activity series so the axis is a timeline, not a list', () => {
    // from = now - (days - 1) * DAY, the convention the page uses.
    const stats = merchantStats([issued({ id: '1' })], { ...opts, from: NOW - 6 * DAY })
    expect(stats.activity).toHaveLength(7)
    expect(stats.activity.every((d, i) => i === 0 || d.day > stats.activity[i - 1].day)).toBe(true)
    expect(stats.activity.reduce((n, d) => n + d.issued, 0)).toBe(1)
  })

  it('buckets issued and returned separately on the same day', () => {
    const stats = merchantStats([issued({ id: '1' }), returned({ id: '2' })], opts)
    const busy = stats.activity.filter((d) => d.issued > 0 || d.redeemed > 0)
    expect(busy).toHaveLength(1)
    expect(busy[0]).toMatchObject({ issued: 1, redeemed: 1 })
  })
})

describe('expiringSoon', () => {
  it('returns vouchers inside the window, soonest first', () => {
    const rows = [
      issued({ id: 'later', expiresAt: NOW + 5 * DAY }),
      issued({ id: 'sooner', expiresAt: NOW + DAY }),
    ]
    expect(expiringSoon(rows, { now: NOW }).map((t) => t.id)).toEqual(['sooner', 'later'])
  })

  it('excludes what has already expired — nothing can be done about it', () => {
    expect(expiringSoon([issued({ id: '1', expiresAt: NOW - DAY })], { now: NOW })).toHaveLength(0)
  })

  it('excludes what is beyond the window, and honours a custom one', () => {
    const rows = [issued({ id: '1', expiresAt: NOW + 20 * DAY })]
    expect(expiringSoon(rows, { now: NOW })).toHaveLength(0)
    expect(expiringSoon(rows, { now: NOW, withinDays: 30 })).toHaveLength(1)
  })

  it('ignores vouchers with no expiry and rows that are not issuances', () => {
    const rows = [issued({ id: '1' }), returned({ id: '2', expiresAt: NOW + DAY })]
    expect(expiringSoon(rows, { now: NOW })).toHaveLength(0)
  })

  it('excludes fully claimed vouchers, keeps part-claimed ones', () => {
    const soon = NOW + DAY
    const rows = [
      issued({ id: 'full', voucherId: 'v1', expiresAt: soon }),
      returned({ id: 'c1', voucherId: 'v1', amount: 300 }),
      returned({ id: 'c2', voucherId: 'v1', amount: 200 }),
      issued({ id: 'part', voucherId: 'v2', expiresAt: soon }),
      returned({ id: 'c3', voucherId: 'v2', amount: 499 }),
      // A claim in another currency does not settle a EUR voucher.
      issued({ id: 'other', voucherId: 'v3', expiresAt: soon }),
      returned({ id: 'c4', voucherId: 'v3', amount: 500, unit: 'XAF', decimals: 0 }),
    ]
    expect(expiringSoon(rows, { now: NOW }).map((t) => t.id)).toEqual(['part', 'other'])
  })
})

describe('outstandingLiability', () => {
  const owed = (rows: WalletTransaction[]) =>
    outstandingLiability(rows, { pubkey: ME, unit: 'EUR', now: NOW })

  it('is what was issued, less what has come back', () => {
    expect(owed([issued({ id: '1' }), issued({ id: '2', amount: 250 })])).toBe(750)
    expect(owed([issued({ id: '1' }), returned({ id: '2', amount: 200 })])).toBe(300)
  })

  it('drops expired coupons, and ignores other merchants and other currencies', () => {
    // An expired coupon is nobody's claim any more. A coupon received from
    // another merchant is money we hold, not money we owe.
    expect(owed([issued({ id: '1', expiresAt: NOW - DAY })])).toBe(0)
    expect(owed([issued({ id: '1', expiresAt: NOW + DAY })])).toBe(500)
    expect(owed([issued({ id: '1' }), returned({ id: '2', merchantId: OTHER })])).toBe(500)
    expect(owed([issued({ id: '1' }), issued({ id: '2', unit: 'XAF', amount: 900 })])).toBe(500)
  })

  it('never goes negative', () => {
    expect(owed([issued({ id: '1' }), returned({ id: '2', amount: 900 })])).toBe(0)
  })

  it('matches claims per voucher: an expired voucher\u2019s claims do not eat a live one', () => {
    const rows = [
      issued({ id: 'old', voucherId: 'v-old', amount: 1000, expiresAt: NOW - DAY }),
      returned({ id: 'c1', voucherId: 'v-old', amount: 1000 }),
      issued({ id: 'live', voucherId: 'v-live', amount: 700, expiresAt: NOW + DAY }),
      returned({ id: 'c2', voucherId: 'v-live', amount: 555 }),
    ]
    expect(owed(rows)).toBe(145)
  })

  it('an over-claimed voucher owes zero, not a credit against others', () => {
    const rows = [
      issued({ id: 'a', voucherId: 'va' }),
      returned({ id: 'c', voucherId: 'va', amount: 900 }),
      issued({ id: 'b', voucherId: 'vb' }),
    ]
    expect(owed(rows)).toBe(500)
  })

  it('legacy floor', () => {
    // Aggregate matching: a coupon part-spent and then expired subtracts from a
    // total it has already left. The floor is what keeps that from reading as
    // the customers owing the merchant.
    expect(owed([returned({ id: '1' })])).toBe(0)
  })
})

/**
 * A Cashlink counts as issued when a customer claims it, not when the stall creates it. Until then
 * it is shown beside the issued figures as waiting, and an unclaimed one is burnt by the gateway.
 */
describe('Cashlinks', () => {
  const link = (over: Partial<WalletTransaction> & { id: string }) =>
    tx({ type: 'cashback', direction: 'out', voucherId: `v-${over.id}`, ...over })

  describe('cashlinkState', () => {
    it('reads each gateway status', () => {
      expect(cashlinkState(link({ id: '1', cashbackStatus: 'Claimed' }), NOW)).toBe('claimed')
      expect(cashlinkState(link({ id: '2', cashbackStatus: 'Expired' }), NOW)).toBe('burnt')
      expect(cashlinkState(link({ id: '3', cashbackStatus: 'Revoked' }), NOW)).toBe('burnt')
      expect(cashlinkState(link({ id: '4', cashbackStatus: 'ManualAttention' }), NOW)).toBe('attention')
    })

    it('counts a link whose status was never read as waiting, since it can still be claimed', () => {
      expect(cashlinkState(link({ id: '1', expiresAt: NOW + DAY }), NOW)).toBe('waiting')
      expect(cashlinkState(link({ id: '2', cashbackStatus: 'Unclaimed' }), NOW)).toBe('waiting')
    })

    it('counts an unread link past its claim window as burnt: it can no longer be claimed', () => {
      expect(cashlinkState(link({ id: '1', expiresAt: NOW - 1 }), NOW)).toBe('burnt')
    })

    it('is undefined for anything that is not a Cashlink', () => {
      expect(cashlinkState(issued({ id: '1' }), NOW)).toBeUndefined()
    })
  })

  describe('issuedAt', () => {
    it('dates a Sell coupon at its sale and a claimed Cashlink at its claim', () => {
      expect(issuedAt(issued({ id: '1', at: NOW - DAY }))).toBe(NOW - DAY)
      expect(
        issuedAt(link({ id: '2', at: NOW - 5 * DAY, cashbackStatus: 'Claimed', claimedAt: NOW - DAY })),
      ).toBe(NOW - DAY)
    })

    it('falls back to creation when a claimed link has no claim time, rather than dropping it', () => {
      expect(issuedAt(link({ id: '1', at: NOW - DAY, cashbackStatus: 'Claimed' }))).toBe(NOW - DAY)
    })

    it('leaves out a link nobody has claimed', () => {
      expect(issuedAt(link({ id: '1' }))).toBeUndefined()
      expect(issuedAt(link({ id: '2', cashbackStatus: 'Expired' }))).toBeUndefined()
    })
  })

  describe('in merchantStats', () => {
    const rows = [
      issued({ id: 'sell', amount: 1000 }),
      link({ id: 'claimed', amount: 300, cashbackStatus: 'Claimed', claimedAt: NOW - DAY }),
      link({ id: 'waiting', amount: 200, expiresAt: NOW + DAY }),
      link({ id: 'burnt', amount: 100, cashbackStatus: 'Expired' }),
      link({ id: 'stuck', amount: 50, cashbackStatus: 'ManualAttention' }),
    ]

    it('counts only claimed links as issued', () => {
      const stats = merchantStats(rows, opts)
      expect(stats.issuedCount).toBe(2)
      expect(stats.issuedValue).toBe(1300)
      expect(stats.totalIssuedValue).toBe(1300)
      expect(stats.cashlinksClaimedCount).toBe(1)
    })

    it('reports the rest beside the issued figures, so nothing goes missing', () => {
      const { cashlinks } = merchantStats(rows, opts)
      expect(cashlinks).toEqual({
        claimed: { count: 1, value: 300 },
        waiting: { count: 1, value: 200 },
        burnt: { count: 1, value: 100 },
        attention: { count: 1, value: 50 },
      })
    })

    it('puts a link in the range it was claimed in, not the one it was created in', () => {
      const old = link({
        id: 'old',
        amount: 300,
        at: NOW - 60 * DAY,
        cashbackStatus: 'Claimed',
        claimedAt: NOW - DAY,
      })
      const stats = merchantStats([old], opts)
      expect(stats.issuedValue).toBe(300)
      expect(stats.activity.at(-2)?.issued).toBe(1)
    })

    it('does not count a claimed link as expired when its claim window closes', () => {
      // The row's expiresAt is the CLAIM window; the voucher the customer holds lives on.
      const stats = merchantStats(
        [link({ id: '1', cashbackStatus: 'Claimed', claimedAt: NOW - DAY, expiresAt: NOW - 1 })],
        opts,
      )
      expect(stats.expired).toBe(0)
      expect(stats.active).toBe(1)
    })
  })

  describe('in outstandingLiability', () => {
    const owed = (rows: WalletTransaction[]) => outstandingLiability(rows, { pubkey: ME, unit: 'EUR', now: NOW })

    it('owes a claimed link, not a waiting one', () => {
      expect(
        owed([
          link({ id: 'claimed', amount: 300, cashbackStatus: 'Claimed' }),
          link({ id: 'waiting', amount: 200 }),
        ]),
      ).toBe(300)
    })

    it('still owes a claimed link after its claim window has closed', () => {
      expect(owed([link({ id: '1', amount: 300, cashbackStatus: 'Claimed', expiresAt: NOW - DAY })])).toBe(300)
    })

    it('subtracts what came back against the link it came from', () => {
      expect(
        owed([
          link({ id: 'x', amount: 300, cashbackStatus: 'Claimed' }),
          returned({ id: 'back', voucherId: 'v-x', amount: 120 }),
        ]),
      ).toBe(180)
    })
  })

  it('leaves claimed links out of expiringSoon, since their voucher expiry is not on the row', () => {
    expect(
      expiringSoon([link({ id: '1', cashbackStatus: 'Claimed', expiresAt: NOW + DAY })], { now: NOW }),
    ).toEqual([])
  })
})

describe('a claimed Cashlink\u2019s voucher expiry', () => {
  const link = (over: Partial<WalletTransaction> & { id: string }) =>
    tx({ type: 'cashback', direction: 'out', voucherId: `v-${over.id}`, cashbackStatus: 'Claimed', ...over })

  it('runs for the stall\u2019s validity from when the link was created', () => {
    const [row] = issuedRows([
      link({ id: '1', at: NOW - 10 * DAY, claimedAt: NOW - DAY, expiresAt: NOW - 3 * DAY, voucherValidityDays: 30 }),
    ])
    expect(row.expiresAt).toBe(NOW + 20 * DAY)
    expect(row.at).toBe(NOW - DAY)
  })

  it('stops being owed once that voucher has expired', () => {
    const owed = outstandingLiability(
      [link({ id: '1', at: NOW - 40 * DAY, voucherValidityDays: 30 })],
      { pubkey: ME, unit: 'EUR', now: NOW },
    )
    expect(owed).toBe(0)
  })

  it('never expires when the stall\u2019s validity is 0, or was not recorded', () => {
    const rows = issuedRows([
      link({ id: '1', voucherValidityDays: 0, expiresAt: NOW - DAY }),
      link({ id: '2', expiresAt: NOW - DAY }),
    ])
    expect(rows.map((r) => r.expiresAt)).toEqual([undefined, undefined])
  })

  it('dates a claim with an unreadable time at creation, not at 1970', () => {
    expect(issuedAt(link({ id: '1', at: NOW - DAY, claimedAt: 0 }))).toBe(NOW - DAY)
  })
})
