/**
 * The numbers behind the vouchers list's claimed pie (`ClaimedPie`).
 *
 * Kept out of the component file so fast refresh keeps working, and so the
 * voucher screen's bar can share `claimedPercent` with the row's pie.
 */
import { expiryState } from './couponExpiry'
import { isClaim } from './issuedVoucher'
import type { WalletTransaction } from './transactions'

/**
 * Claimed share of a voucher's face value, as a whole percent in 0..100.
 *
 * Rounded, but never to the ends unless it is really there: a sliver claimed
 * reads 1%, not 0%, and a voucher one coin short reads 99%, not 100%. A
 * merchant glancing at "100%" will assume nothing is left to come in.
 * Over-claimed (a coupon can come back for more than one row recorded going
 * out) clamps at 100. A zero or broken face value reads 0.
 */
export function claimedPercent(claimedMinor: number, faceMinor: number): number {
  if (!Number.isFinite(claimedMinor) || !Number.isFinite(faceMinor) || faceMinor <= 0) return 0
  if (claimedMinor <= 0) return 0
  if (claimedMinor >= faceMinor) return 100
  return Math.min(99, Math.max(1, Math.round((claimedMinor / faceMinor) * 100)))
}

/**
 * Everything claimed against one issuance: the same `isClaim` join and the
 * same sum `issuedVoucher` uses, so a row's pie and the bar behind it agree.
 */
export function claimedMinorFor(rows: readonly WalletTransaction[], issuance: WalletTransaction): number {
  let total = 0
  for (const tx of rows) {
    if (isClaim(tx, issuance) && Number.isFinite(tx.amount)) total += tx.amount
  }
  return total
}

export type PieTone = 'fine' | 'soon' | 'urgent'

/**
 * The pie's fill tone and the words that go with it, from the app's one
 * expiry rule (`expiryState`, the same thresholds as `ExpiryBadge`): over 7
 * days or no expiry is fine, 7 days or less is soon, the last day or already
 * expired is urgent. The words are what a screen reader hears, so colour is
 * never the only signal.
 */
export function pieExpiry(expiresAt: number | undefined, now: number): { tone: PieTone; words: string } {
  const state = expiryState({ expires_at: expiresAt }, now)
  if (state.kind === 'none') return { tone: 'fine', words: 'no expiry' }
  if (state.kind === 'expired') return { tone: 'urgent', words: `expired ${state.dateText}` }
  const words = state.label.charAt(0).toLowerCase() + state.label.slice(1)
  return { tone: state.tone === 'calm' ? 'fine' : state.tone, words }
}

const C = 8
export const R_RING = 7
export const R_WEDGE = 5

/** SVG path for a wedge from 12 o'clock, clockwise, covering `percent`. */
export function wedgePath(percent: number): string {
  const p = Math.min(100, Math.max(0, percent))
  if (p <= 0) return ''
  if (p >= 100) {
    // Two half arcs: a single arc whose start and end coincide draws nothing.
    return `M${C} ${C - R_WEDGE}A${R_WEDGE} ${R_WEDGE} 0 1 1 ${C} ${C + R_WEDGE}A${R_WEDGE} ${R_WEDGE} 0 1 1 ${C} ${C - R_WEDGE}Z`
  }
  const angle = (p / 100) * 2 * Math.PI
  const x = +(C + R_WEDGE * Math.sin(angle)).toFixed(3)
  const y = +(C - R_WEDGE * Math.cos(angle)).toFixed(3)
  return `M${C} ${C}L${C} ${C - R_WEDGE}A${R_WEDGE} ${R_WEDGE} 0 ${p > 50 ? 1 : 0} 1 ${x} ${y}Z`
}

/** `claimedMinorFor` for each row on a page, keyed by row id. */
export function claimedMap(
  rows: readonly WalletTransaction[] | undefined,
  page: readonly WalletTransaction[],
): Map<string, number> {
  const out = new Map<string, number>()
  if (!rows) return out
  for (const issuance of page) out.set(issuance.id, claimedMinorFor(rows, issuance))
  return out
}
