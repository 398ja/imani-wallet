import { ShieldCheck, ShieldAlert } from 'lucide-react'

import { Panel } from './ui'
import { formatFace } from '../lib/format'
import { relativeTime } from '../lib/relativeTime'
import { summariseReconciliation, type ReconciliationLine } from '../lib/reconcileIssuance'
import { describeUnderstatedLine } from '../lib/issuedVoucherWording'
import type { WalletTransaction } from '../lib/transactions'

/**
 * Where this opening's Cashlink status check stands, and when the last complete one finished.
 * `failed` is a check that did not hear back about every open link: offline, or the portal down.
 */
export type CashlinkCheck = {
  state: 'checking' | 'done' | 'failed'
  lastCheckedAt: number | undefined
}

/**
 * What a merchant's own issuance history says when it is re-checked.
 *
 * ## Why this screen exists
 *
 * A stall's records are its own, kept on its own device and encrypted to its
 * own key, so the only reason to believe them has always been that they are
 * yours. With the warrant stored beside each sale, the same history becomes
 * something anyone holding it can verify — including the merchant, about their
 * own past.
 *
 * The question it answers is "does what I issued match what I authorised", and
 * the row worth looking at is a **mismatch**: a sale whose stored figures no
 * longer agree with the signature filed beside them.
 *
 * ## What it deliberately does not claim
 *
 * "Authorised" is not "paid". A warrant proves the stall meant to issue a
 * value; on cash nothing else proves money arrived, because there is no third
 * party to ask. The attested figure is shown separately for exactly that
 * reason — collapsing the two would let a merchant read their own
 * authorisation as proof of payment, which it has never been.
 */
export function IssuanceReconciliation({
  transactions,
  stallPubkey,
  now,
  cashlinkCheck,
}: {
  transactions: readonly WalletTransaction[]
  stallPubkey: string
  /** When the rows were read: decides whether a Cashlink's claim window has closed. */
  now: number
  /** How fresh the Cashlink claims are. Absent: say nothing about it. */
  cashlinkCheck?: CashlinkCheck
}) {
  const lines = summariseReconciliation(transactions, stallPubkey, now)

  // Nothing issued. Rendering an empty table of zeroes would teach a merchant
  // that this screen is usually blank, which is how a panel stops being read.
  if (lines.length === 0) return null

  return (
    <Panel className="mt-4 p-5">
      <p className="font-medium text-mono-900 dark:text-mono-50">Coupons you issued</p>
      <p className="mt-1 text-sm text-mono-500">
        Re-checks every sale against the signature stored with it. “Authorised” means this
        stall signed for it; it does not mean the money arrived.
      </p>

      {lines.map((line) => (
        <div key={line.unit} className="mt-4 border-t border-mono-200 pt-3 dark:border-mono-700">
          <div className="flex items-start gap-3">
            {line.counts.mismatch > 0 ? (
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-500" aria-hidden />
            ) : (
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-mono-400" aria-hidden />
            )}
            <div className="min-w-0">
              <p className="font-medium text-mono-900 dark:text-mono-50">
                {formatFace(line.authorisedMinor, { unit: line.unit, decimals: line.decimals })} authorised
              </p>
              <p className="mt-1 text-sm text-mono-500">
                {describeAuthorisedCount(line.counts)} this stall signed for
                {line.attestedMinor > 0 && (
                  <>
                    {' · '}
                    {formatFace(line.attestedMinor, { unit: line.unit, decimals: line.decimals })} the
                    customer also signed for
                  </>
                )}
              </p>

              {/* Stated, never alarmed about. Every sale issued before warrants
                  shipped is here, and so is every sale a terminal made, because
                  a terminal's key is not the stall's. Colouring these red would
                  bury the one row that actually disagrees with itself. */}
              {line.counts.unwarranted > 0 && (
                <p className="mt-1 text-sm text-mono-500">
                  {formatFace(line.unwarrantedMinor, { unit: line.unit, decimals: line.decimals })} carries
                  no signature — older sales, and sales made on a terminal.
                </p>
              )}

              {/* The row that wants a human. A stored warrant that no longer
                  covers the sale beside it means one of the two changed after
                  the fact. */}
              {line.counts.mismatch > 0 && (
                <p className="mt-1 text-sm font-medium text-red-600 dark:text-red-400">
                  {formatFace(line.mismatchedMinor, { unit: line.unit, decimals: line.decimals })} does not
                  match its signature — {line.counts.mismatch} sale
                  {line.counts.mismatch === 1 ? '' : 's'} to look at.
                </p>
              )}

              {/* A sale signed for more than reached the customer (#462). Every
                  signature holds, so this is not worded as a mismatch: it is
                  usually a split sale that stopped part-way. Its own line, so
                  the amount missing is the figure a merchant acts on. */}
              {line.counts.understated > 0 && (
                <p className="mt-1 text-sm font-medium text-amber-700 dark:text-amber-400">
                  {describeUnderstatedLine(line, (minor) =>
                    formatFace(minor, { unit: line.unit, decimals: line.decimals }),
                  )}
                </p>
              )}

              <CashlinkBreakdown line={line} check={cashlinkCheck} now={now} />
            </div>
          </div>
        </div>
      ))}
    </Panel>
  )
}

/**
 * "12 sales", or "14 coupons in 12 sales" when the portal split some of them.
 *
 * The rows are coupons, not sales: a sale too large for one coupon is several rows under one
 * warrant. Calling the row count "sales" overstated how many times the stall sold.
 */
function describeAuthorisedCount(counts: ReconciliationLine['counts']): string {
  const sales = `${counts.authorisedSales} sale${counts.authorisedSales === 1 ? '' : 's'}`
  if (counts.authorised === counts.authorisedSales) return sales
  return `${counts.authorised} coupon${counts.authorised === 1 ? '' : 's'} in ${sales}`
}

/**
 * Where the stall's coupons and Cashlinks stand, as the Dashboard counts them.
 *
 * A Cashlink counts as issued when a customer claims it, not when it is created, so until then
 * it sits beside "Issued" as waiting, and is burnt if its window closes first. Laid out so the
 * lines add up to the total: a merchant comparing this screen to the Dashboard finds the same
 * "Issued" figure here, and the rest named rather than missing.
 *
 * Only shown when the stall has made Cashlinks. Without them "Issued" is the whole of it, and a
 * breakdown of one line is noise.
 */
function CashlinkBreakdown({
  line,
  check,
  now,
}: {
  line: ReconciliationLine
  check: CashlinkCheck | undefined
  now: number
}) {
  const { sellMinor, cashlinks, issuedMinor, totalMinor } = line.breakdown
  const made =
    cashlinks.claimed.count + cashlinks.waiting.count + cashlinks.burnt.count + cashlinks.attention.count
  if (made === 0) return null

  const money = (minor: number) => formatFace(minor, { unit: line.unit, decimals: line.decimals })
  const links = (count: number) => `${count} link${count === 1 ? '' : 's'}`

  return (
    <div className="mt-4 overflow-hidden rounded-xl border border-mono-200 text-sm dark:border-mono-700">
      <div className="border-b border-mono-200 px-3 py-2.5 dark:border-mono-700">
        <div className="flex justify-between gap-3 font-medium text-mono-900 dark:text-mono-50">
          <span>Issued</span>
          <span>{money(issuedMinor)}</span>
        </div>
        <div className="mt-1 flex justify-between gap-3 text-mono-500">
          <span>Sell coupons</span>
          <span>{money(sellMinor)}</span>
        </div>
        <div className="flex justify-between gap-3 text-mono-500">
          <span>Cashlinks, once claimed</span>
          <span>{money(cashlinks.claimed.value)}</span>
        </div>
        <p className="mt-1 text-xs text-mono-500">Same as “Issued in total” on your Dashboard.</p>
      </div>

      {cashlinks.waiting.count > 0 && (
        <div className="border-b border-mono-200 bg-amber-50 px-3 py-2.5 text-amber-800 dark:border-mono-700 dark:bg-amber-950/40 dark:text-amber-300">
          <div className="flex justify-between gap-3 font-medium">
            <span>Cashlinks waiting to be claimed</span>
            <span>{money(cashlinks.waiting.value)}</span>
          </div>
          <p className="mt-0.5 text-xs">
            {links(cashlinks.waiting.count)}. Counted as issued when claimed.
          </p>
        </div>
      )}

      {cashlinks.burnt.count > 0 && (
        <div className="border-b border-mono-200 px-3 py-2.5 dark:border-mono-700">
          <div className="flex justify-between gap-3 text-mono-900 dark:text-mono-50">
            <span>Cashlinks expired or withdrawn</span>
            <span>{money(cashlinks.burnt.value)}</span>
          </div>
          <p className="mt-0.5 text-xs text-mono-500">
            {links(cashlinks.burnt.count)}. Never claimed, so nothing is owed.
          </p>
        </div>
      )}

      {/* A burn that failed and was parked for a person: the value may still be out there. */}
      {cashlinks.attention.count > 0 && (
        <div className="border-b border-mono-200 px-3 py-2.5 text-red-700 dark:border-mono-700 dark:text-red-400">
          <div className="flex justify-between gap-3 font-medium">
            <span>Cashlinks that need a check</span>
            <span>{money(cashlinks.attention.value)}</span>
          </div>
          <p className="mt-0.5 text-xs">
            {links(cashlinks.attention.count)}. Withdrawing or expiring did not finish.
          </p>
        </div>
      )}

      <div className="flex justify-between gap-3 bg-mono-100 px-3 py-2.5 font-medium text-mono-900 dark:bg-mono-800 dark:text-mono-50">
        <span>Total</span>
        <span>{money(totalMinor)}</span>
      </div>
      {/* Only while something is waiting: a claimed, expired or withdrawn link
          has settled, and no check can change it. */}
      {cashlinks.waiting.count > 0 && check && (
        <p className="px-3 py-2 text-xs text-mono-500" data-testid="cashlink-checked">
          {describeCheck(check, now)}
        </p>
      )}
    </div>
  )
}

/**
 * When the waiting links were last confirmed still waiting, in words.
 *
 * The time shown is the last COMPLETE check, so a failed one never makes the figures look fresher
 * than they are; it is said alongside instead.
 */
function describeCheck(check: CashlinkCheck, now: number): string {
  const last =
    check.lastCheckedAt === undefined
      ? undefined
      : relativeTime(check.lastCheckedAt, Math.max(now, check.lastCheckedAt)).toLowerCase()
  if (check.state === 'checking') {
    return last ? `Checking Cashlink claims… Last checked ${last}.` : 'Checking Cashlink claims…'
  }
  if (check.state === 'failed') {
    return last
      ? `Could not check Cashlink claims just now. Last checked ${last}.`
      : 'Could not check Cashlink claims, so a recent claim may still show as waiting.'
  }
  return `Cashlink claims checked ${last ?? 'just now'}.`
}
