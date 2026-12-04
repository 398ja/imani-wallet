/**
 * Coupon totals rounded ONCE per voucher (staging 2026-11-02, "georges 8.98 vs 8.99").
 *
 * A checkout code's change comes back as one coupon row per re-signed proof. Each row's face is its
 * token's credit, `creditableFaceValue`, which rounds on its own: 8192 + 4096 + 512 + 128 + 64 + 16
 * sats at 0.0691443 c/sat is 899.43 c exactly, but the six rows round to 566 + 283 + 35 + 9 + 4 + 1
 * = 898. Nothing is lost.
 *
 * The rule: a voucher's total is `floor(sum of its rows' exact shares)`, clamped to the signed face,
 * unless its rows' stored faces already sum to that exact total ROUNDED (#551: shares filed by
 * largest remainder, as #384 files a take-back and a split receive does), when that sum is the total.
 * FLOOR, not round, because that is what the redemption ledger books for the same parts
 * (`cumulativeCredit` in `@imani/redemption`: the credits of a voucher's parts always sum to
 * `floor(total exact)`), so the total never shows a cent the coupons cannot cover (899.6 shows 899,
 * never 900). A voucher held as one row keeps its stored figure.
 *
 * Spending still draws per row (each part is credited `creditableFaceValue` of its own token), so
 * what a spend may draw is `spendableTotal`: the smaller of the per-row sum and this total.
 */
import type { VoucherRow } from '@imani/wallet-storage'
import { creditableFaceValue, exactFaceValue, parseVoucherToken, tokenProofs, voucherOfProof } from './voucherToken'

type Row = Pick<VoucherRow, 'token' | 'face_value'> & { voucher_id?: string | null; status?: string | null }

/** What one row reads as for a total, or null when it cannot be read (then it counts as stored). */
function readable(row: Row): { voucherId: string; exact: number; credit: number; faceCap: number } | null {
  // Only active money is rounded together: anything else counts as stored.
  const status = String(row.status ?? '').toLowerCase()
  if (status !== '' && status !== 'active') return null
  const facts = tokenFacts(row.token)
  // A stored figure that is not the token's own credit (give or take the gateway's rounding of a
  // split) was set on purpose (#384 shares, a restated carve): it is summed as stored.
  if (!facts || typeof row.face_value !== 'number' || Math.abs(row.face_value - facts.credit) > 1) return null
  return facts
}

type TokenFacts = { voucherId: string; exact: number; credit: number; faceCap: number }
const factsByToken = new Map<string, TokenFacts | null>()

/** What a token says about its own value, null when locked or unreadable. A pure function of the token, so kept. */
function tokenFacts(token: string): TokenFacts | null {
  if (typeof token !== 'string') return tokenFactsOf(token)
  const hit = factsByToken.get(token)
  if (hit !== undefined) return hit
  const facts = tokenFactsOf(token)
  if (factsByToken.size >= 4096) factsByToken.clear()
  factsByToken.set(token, facts)
  return facts
}

function tokenFactsOf(token: string): TokenFacts | null {
  try {
    if (tokenProofs(token).some((p) => voucherOfProof(p)?.lockKey)) return null
    const parsed = parseVoucherToken(token)
    const { faceValue: credit } = creditableFaceValue(parsed)
    return Object.freeze({ voucherId: `${parsed.voucher.voucherId}|${parsed.mintUrl}|${parsed.voucher.unit}`, exact: exactFaceValue(parsed), credit, faceCap: parsed.voucher.faceValue })
  } catch {
    return null
  }
}

/**
 * The total of these coupon rows, minor units: exact shares summed per voucher and rounded once
 * (`Math.floor`, clamped to the voucher's signed face), what the redemption ledger credits them for.
 * A voucher held as one row counts its stored face, unchanged. Assumes one unit (callers group).
 */
export function roundedOnceTotal(rows: readonly Row[]): number {
  return groupTotal(rows, true)
}

/** The ledger's figure: the floor of each voucher's exact total, never the shares' rounded sum. */
function ledgerTotal(rows: readonly Row[]): number {
  return groupTotal(rows, false)
}

function groupTotal(rows: readonly Row[], shares: boolean): number {
  let total = 0
  const byVoucher = new Map<string, { rows: Row[]; exact: number; stored: number; cap: number }>()
  for (const row of rows) {
    const r = readable(row)
    if (!r) {
      total += Number(row.face_value ?? 0)
      continue
    }
    const g = byVoucher.get(r.voucherId) ?? { rows: [], exact: 0, stored: 0, cap: r.faceCap }
    g.rows.push(row)
    g.exact += r.exact
    g.stored += Number(row.face_value ?? 0)
    byVoucher.set(r.voucherId, g)
  }
  for (const g of byVoucher.values()) {
    if (g.rows.length === 1) {
      total += g.stored
      continue
    }
    // #551: rows filed with shares of one exact total (#384's largest remainder, a split receive)
    // already add up to that total ROUNDED, not floored: two €0.50 parts of 49.9 c exact each are
    // filed as 50 + 50 (0-face proofs included), and flooring 99.8 showed €0.99. When the stored
    // faces are exactly the rounded exact total, they are that total. Otherwise the floor stands,
    // which is what corrects per-row rounding drift in either direction (georges, 0.6 c/sat).
    const rounded = Math.round(g.exact + 1e-9)
    const once = shares && g.stored === rounded ? rounded : Math.floor(g.exact + 1e-9)
    total += g.cap > 0 ? Math.min(once, g.cap) : once
  }
  return total
}

/**
 * What a spend may draw from these rows, minor units: never more than the per-row credits a spend
 * draws part by part, and never more than the floor of each voucher's exact total (what the ledger
 * covers). Never above `roundedOnceTotal` either, which is never below that floor.
 */
export function spendableTotal(rows: readonly (Row & { face_value?: number | null })[], perRow: readonly number[] = rows.map((r) => Number(r.face_value ?? 0))): number {
  // The ledger's floor, not the balance shown: #551's shares are what was received, but a spend is
  // credited `cumulativeCredit` of the exact value, so a code never offers the cent it cannot cover.
  return Math.min(perRow.reduce((s, v) => s + v, 0), ledgerTotal(rows))
}

/**
 * Why an amount within the balance still cannot go, for Pay and Send: the balance is rounded once
 * per voucher, a spend draws coupon by coupon, and each coupon rounds down on its own. Null when the
 * amount fits what can be spent, or when it is over the balance anyway (then "Short by" says it).
 */
export function roundingShortfallNote(
  amount: number,
  spendable: number,
  balance: number,
  format: (minor: number) => string,
): string | null {
  if (amount <= spendable || amount > balance) return null
  return (
    `You can use up to ${format(spendable)} of your ${format(balance)}. ` +
    'It is held as several vouchers, and each one rounds down.'
  )
}
