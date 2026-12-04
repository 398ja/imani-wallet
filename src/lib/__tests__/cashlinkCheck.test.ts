/**
 * @vitest-environment jsdom
 */
/**
 * When the stall last heard back about its waiting Cashlinks. Only final statuses are written to
 * the rows, so without this a link checked a minute ago and one never checked look the same.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { CASHLINK_CHECKED_PREFIX, checkCashlinks, lastCashlinkCheck } from '../cashbackVouchers'
import type { CashbackStatusReading } from '../cashback'
import type { WalletTransaction } from '../transactions'

const NOW = 1_800_000_000_000
const STALL = 'a'.repeat(64)

const link = (id: string): WalletTransaction => ({
  id: `cashback:${id}`,
  type: 'cashback',
  direction: 'out',
  at: 1,
  amount: 500,
  unit: 'EUR',
  decimals: 2,
  cashbackId: id,
  voucherId: `v-${id}`,
})

const ports = (answer: (id: string) => CashbackStatusReading | null) => ({
  fetchStatus: async (id: string) => answer(id),
  recordStatus: async () => {},
  now: NOW,
})

afterEach(() => localStorage.clear())

describe('checkCashlinks', () => {
  it('records the time when the portal answered for every waiting link', async () => {
    const result = await checkCashlinks(STALL, [link('a'), link('b')], ports(() => ({ status: 'Unclaimed' })))

    expect(result).toEqual({ complete: true, lastCheckedAt: NOW })
    expect(lastCashlinkCheck(STALL)).toBe(NOW)
  })

  it('keeps the previous time when any link went unanswered, so half a check never looks fresh', async () => {
    localStorage.setItem(CASHLINK_CHECKED_PREFIX + STALL, String(NOW - 3_600_000))

    const result = await checkCashlinks(
      STALL,
      [link('a'), link('b')],
      ports((id) => (id === 'a' ? { status: 'Claimed' } : null)),
    )

    expect(result).toEqual({ complete: false, lastCheckedAt: NOW - 3_600_000 })
  })

  it('counts a pass with nothing left to ask as complete', async () => {
    const result = await checkCashlinks(STALL, [], ports(() => null))
    expect(result.complete).toBe(true)
    expect(lastCashlinkCheck(STALL)).toBe(NOW)
  })

  it('keeps each stall to its own time', async () => {
    await checkCashlinks(STALL, [], ports(() => null))
    expect(lastCashlinkCheck('b'.repeat(64))).toBeUndefined()
  })

  it('reads an unparseable record as never checked', () => {
    localStorage.setItem(CASHLINK_CHECKED_PREFIX + STALL, 'soon')
    expect(lastCashlinkCheck(STALL)).toBeUndefined()
  })
})
