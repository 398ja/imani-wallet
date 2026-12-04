import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Clock } from 'lucide-react'

import {
  Screen,
  BackLink,
  PageHeader,
  Panel,
  ListSection,
  SeeAll,
  DetailRow,
} from '../components/ui'
import { SubscriptionNotice } from '../components/SubscriptionNotice'
import { listTransactions, onWalletChanged } from '../lib/wallet'
import { checkCashlinks } from '../lib/cashbackVouchers'
import { toTransaction, type WalletTransaction } from '../lib/transactions'
import {
  expiringSoon,
  merchantStats,
  outstandingLiability,
  type MerchantStats,
} from '../lib/stats'
import { currencyDecimals, formatDate, formatFace } from '../lib/format'
import type { MerchantProfile } from '../lib/merchant'
import { DEFAULT_RANGE_DAYS, RANGES, rangeFrom } from '../lib/dashboardRange'
import { DisputeDeadlineAlert } from '../components/DisputeAlert'

/**
 * Dashboard — possa-merchant's, on data this wallet can actually stand behind.
 *
 * Same three panels as `DashboardPage` there: the metric tiles, the status
 * snapshot, and the daily activity. The source is different and has to be: the
 * composite endpoint those read is live here and returns zeros, because it
 * cannot see coupons issued through the Sell flow. See `lib/stats.ts`.
 *
 * It also carries the money now. The till used to open on the balance, and a
 * merchant serving a customer had their outstanding liability on screen with the
 * customer looking at it — so what they owe, what they have taken in, and what
 * is about to expire all moved here, behind a menu tap. The till is the two
 * buttons and nothing else. See MerchantHomePage.
 *
 * No chart.js. possa lazy-loads ~60KB for its activity chart; this series is a
 * handful of integers per day and CSS bars draw it with no dependency at all.
 * Swap in a charting library the day this needs axes, tooltips and zoom.
 */

/**
 * How many expiring vouchers the dashboard shows before linking out.
 *
 * Three, because this section is a nudge rather than a report — see the comment
 * at the section itself. The full list lives at `/merchant/expiring`.
 */
const EXPIRING_PREVIEW = 3

export function MerchantDashboardPage({
  pubkey,
  merchant,
}: {
  pubkey: string
  merchant: MerchantProfile
}) {
  const [days, setDays] = useState<number>(DEFAULT_RANGE_DAYS)
  const [stats, setStats] = useState<MerchantStats | null>(null)
  const [owed, setOwed] = useState(0)
  /**
   * Every voucher expiring inside the window, not just the three on screen.
   *
   * The count is the reason: the section shows the three most urgent, and the
   * link out has to say how many there are in total — and the "Expiring soon"
   * row in the issued summary below counts the same set. Slicing at load time
   * would leave both saying "3" forever.
   */
  const [expiring, setExpiring] = useState<WalletTransaction[]>([])
  const cashlinksChecked = useRef(false)

  useEffect(() => {
    const load = async () => {
      // Only the transactions now. `listVouchers` used to be fetched alongside
      // for the "Taken in" total, which has gone — see the balance panel.
      const rows = (await listTransactions()).map(toTransaction)
      // A Cashlink moves from "waiting" into the issued figures when a customer
      // claims it, and this device only learns that by asking the gateway. Asked
      // once per opening, held in a ref: each status written back fires the change
      // event that reloads the figures, and picking another range reruns this
      // effect, and neither must ask again.
      if (!cashlinksChecked.current) {
        cashlinksChecked.current = true
        void checkCashlinks(pubkey, rows)
      }
      const now = Date.now()
      setOwed(outstandingLiability(rows, { pubkey, unit: merchant.issuanceCurrency, now }))
      // `Date.now()` here in the effect, not in the render body — an expiry that
      // silently flips between renders is the impurity lint catches elsewhere.
      // `expiringSoon` returns them soonest-first, which is the order that makes
      // a capped list worth capping: the three shown are the three most urgent.
      setExpiring(expiringSoon(rows, { now }))
      setStats(
        merchantStats(rows, {
          pubkey,
          unit: merchant.issuanceCurrency,
          decimals: currencyDecimals(merchant.issuanceCurrency),
          // From local midnight: "Today" is midnight to now, "7 days" is today
          // plus the six before it, and the chart gets exactly 7 columns.
          from: rangeFrom(days, now),
          now,
        }),
      )
    }
    load()
    return onWalletChanged(load)
  }, [pubkey, merchant.issuanceCurrency, days])

  const issuance = {
    unit: merchant.issuanceCurrency,
    decimals: currencyDecimals(merchant.issuanceCurrency),
  }
  const money = (minor: number) => formatFace(minor, issuance)

  return (
    <Screen>
      <BackLink to="/" label="Till" />
      <PageHeader title="Dashboard" />

      {/* The subscription notice lives HERE, not on the till, and the reason is
          the same one that emptied the till of everything else: a till is held
          facing outward, and "your subscription ends in 5 days" is the stall's
          private business, not something to show the person being served.

          The Dashboard is where the owner already comes to read what they owe
          and what is expiring, on purpose and away from the counter — which is
          exactly the moment a renewal reminder can be acted on. The DM covers
          the owner who is not looking at the app at all; between them the
          ticket's "reaches them at the till" is honoured without putting billing
          in front of a customer.

          It renders nothing at all outside the seven-day window, so this costs
          an absent element on every other day of the year. */}
      <SubscriptionNotice pubkey={pubkey} />

      {/* payment-adapter#353: open card disputes and their evidence deadlines, on the owner's
          screen and never the till, for the same reason as the subscription notice. */}
      <DisputeDeadlineAlert stallPubkey={pubkey} />

      {/* The balance, off the till and onto the screen you choose to open.

          Only what is owed. "Taken in" used to sit under it — the customer
          wallet's headline figure, carried over when the money moved here — but
          on a merchant's dashboard it answers a question nobody was asking: it
          totals the vouchers this wallet HOLDS, which for a stall is whatever
          they happen to have been paid in vouchers, not their takings. The
          takings are below, in "Value taken", computed over the chosen range and
          in the merchant's own issuance currency. Two numbers both looking like
          income, disagreeing, is worse than one. */}
      <Panel className="mb-6 p-5">
        <p className="text-sm text-mono-500">Outstanding vouchers</p>
        <p className="text-amount text-mono-900 dark:text-mono-50">{formatFace(owed, issuance)}</p>
        {/* The overall total, beside what is still owed: every voucher this stall has issued, in its
            issuance currency, whatever range is picked below ("Value issued" there is the range). */}
        <div className="mt-3 border-t border-mono-200 pt-3 dark:border-mono-800" data-testid="total-issued">
          <p className="text-sm text-mono-500">Issued in total</p>
          <p className="text-xl font-semibold text-mono-900 dark:text-mono-50">
            {stats === null ? '…' : money(stats.totalIssuedValue)}
          </p>
        </div>
        {/* Cashlinks count as issued when a customer claims them, so the ones
            nobody has claimed yet are in neither figure above. Shown here rather
            than left out, because each can still be claimed and become owed.
            Absent when there are none, like "Expiring soon" below. */}
        {stats !== null && stats.cashlinks.waiting.count > 0 && (
          <div
            className="mt-3 flex items-start gap-3 border-t border-dashed border-mono-300 pt-3 dark:border-mono-700"
            data-testid="cashlinks-waiting"
          >
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="flex justify-between gap-3">
                <p className="font-medium text-mono-900 dark:text-mono-50">
                  Cashlinks waiting to be claimed
                </p>
                <p className="font-medium text-mono-900 dark:text-mono-50">
                  {money(stats.cashlinks.waiting.value)}
                </p>
              </div>
              <p className="mt-0.5 text-sm text-mono-500">
                {stats.cashlinks.waiting.count} link{stats.cashlinks.waiting.count === 1 ? '' : 's'}.
                Not in the totals above until a customer claims them.
              </p>
              <Link to="/merchant/coupons" className="mt-1 inline-block text-sm font-medium text-mono-700 underline dark:text-mono-300">
                See your Cashlinks
              </Link>
            </div>
          </div>
        )}
      </Panel>

      {/*
        Rendered only when there is something to act on. An "Expiring soon (0)"
        box every day of the year trains a merchant to stop reading it, so the
        section is absent rather than empty — its presence IS the signal.

        Capped at three. This is a prompt to act, not a report: a merchant
        glancing at the dashboard needs the most urgent few, and a list that can
        run to dozens pushes the rest of the screen off the phone. `expiringSoon`
        sorts soonest-first, so the three shown are the three that matter. The
        rest are one tap away, and the link says how many.
      */}
      {expiring.length > 0 && (
        <ListSection
          title="Expiring soon"
          action={
            expiring.length > EXPIRING_PREVIEW ? (
              <SeeAll to="/merchant/expiring" count={expiring.length} />
            ) : undefined
          }
        >
          {expiring.slice(0, EXPIRING_PREVIEW).map((tx) => (
            <Link
              key={tx.id}
              to={`/merchant/coupon/${encodeURIComponent(tx.voucherId ?? '')}`}
              className="flex items-center gap-3 p-4 press-row"
            >
              <Clock className="h-4 w-4 shrink-0 text-red-500" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-mono-900 dark:text-mono-50">
                  {tx.memo || 'Voucher issued'}
                </p>
                <p className="truncate text-sm text-mono-500">Expires {formatDate(tx.expiresAt)}</p>
              </div>
              <p className="shrink-0 text-right text-mono-900 dark:text-mono-50">
                {formatFace(tx.amount, { unit: tx.unit, decimals: tx.decimals })}
              </p>
            </Link>
          ))}
        </ListSection>
      )}

      <div className="mb-6 grid grid-cols-3 gap-2">
        {RANGES.map((range) => {
          const active = days === range.days
          return (
            <button
              key={range.days}
              type="button"
              onClick={() => setDays(range.days)}
              aria-pressed={active}
              className={`pressable rounded-2xl border py-2 text-sm font-medium ${
                active
                  ? 'border-mono-900 bg-mono-900 text-mono-50 dark:border-mono-50 dark:bg-mono-50 dark:text-mono-900'
                  : 'border-mono-200 text-mono-600 hover:bg-mono-100 dark:border-mono-800 dark:text-mono-300 dark:hover:bg-mono-900'
              }`}
            >
              {range.label}
            </button>
          )
        })}
      </div>

      {stats === null ? (
        <Panel className="p-5 text-center text-sm text-mono-500">Loading…</Panel>
      ) : (
        <>
          {/* The five possa shows: issued, redeemed, rate, and the two values. */}
          <div className="mb-6 grid grid-cols-2 gap-3">
            <Tile
              label="Vouchers issued"
              value={String(stats.issuedCount)}
              hint={
                stats.cashlinksClaimedCount > 0
                  ? `incl. ${stats.cashlinksClaimedCount} Cashlink${stats.cashlinksClaimedCount === 1 ? '' : 's'} claimed`
                  : undefined
              }
            />
            <Tile label="Came back" value={String(stats.redeemedCount)} />
            <Tile label="Value issued" value={money(stats.issuedValue)} />
            <Tile label="Value taken" value={money(stats.redeemedValue)} />
            <Tile
              label="Redemption rate"
              value={`${Math.round(stats.redemptionRate * 100)}%`}
              wide
            />
          </div>

          <ListSection title="Vouchers you have issued">
            <DetailRow label="Still valid" value={String(stats.active)} />
            {/*
              A subset of "Still valid", not a third category — these are valid
              vouchers that stop being valid within the week. It sits directly
              under the total it is carved out of, so the relationship is read
              rather than explained.

              Counted from `expiring`, which is the same set the section above
              lists, so the row and the list can never disagree. Unlike that
              section this row is ALWAYS shown: in a summary of counts a zero is
              information ("nothing needs chasing"), whereas an empty panel is
              just clutter.
            */}
            <DetailRow label="Expiring soon" value={String(expiring.length)} />
            <DetailRow label="Expired" value={String(stats.expired)} />
            {/* Not a voucher yet, so not in the counts above: see the panel at the top. */}
            {stats.cashlinks.waiting.count > 0 && (
              <DetailRow
                label="Cashlinks waiting to be claimed"
                value={String(stats.cashlinks.waiting.count)}
              />
            )}
            {stats.cashlinks.attention.count > 0 && (
              <DetailRow
                label="Cashlinks that need a check"
                value={String(stats.cashlinks.attention.count)}
              />
            )}
            {/*
              No "redeemed" or "revoked" row, which possa's snapshot has. Neither
              is knowable here: a coupon is bearer value in the customer's wallet
              until it comes back, and there is no revoke on this stack. "Came
              back" above counts what actually returned, which is the honest
              version of the same question.
            */}
          </ListSection>

          {/* No chart for Today. One day is one bar, and a single bar says
              nothing the "Vouchers issued" and "Came back" tiles above do not
              already say in plain numbers. Hourly bars were the alternative;
              they would need a second bucketing mode in merchantStats for a
              chart a till-side glance does not need. */}
          {days > 1 && (
            <ListSection title="Activity">
              <div className="p-4">
                <ActivityChart activity={stats.activity} />
                <div className="mt-3 flex items-center justify-center gap-4 text-xs text-mono-500">
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-2 w-2 rounded-full bg-mono-900 dark:bg-mono-50" />
                    Issued
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-2 w-2 rounded-full bg-green-600" />
                    Came back
                  </span>
                </div>
              </div>
            </ListSection>
          )}

          {stats.otherCurrencyCount > 0 && (
            <p className="text-center text-xs text-mono-400">
              {stats.otherCurrencyCount} record
              {stats.otherCurrencyCount === 1 ? '' : 's'} in another currency
              {stats.otherCurrencyCount === 1 ? ' is' : ' are'} not counted here.
            </p>
          )}

          {/*
            Said plainly rather than left for someone to discover: these are the
            merchant's own records, not the gateway's ledger — and they follow
            the key, not the browser, now that each sale is published encrypted
            (lib/issuedRecords.ts).
          */}
          <p className="mt-2 text-center text-xs text-mono-400">
            Counted from your own sales, restored from your key.
          </p>
        </>
      )}
    </Screen>
  )
}

function Tile({
  label,
  value,
  wide,
  hint,
}: {
  label: string
  value: string
  wide?: boolean
  hint?: string
}) {
  return (
    <div
      className={`rounded-2xl border border-mono-200 p-4 dark:border-mono-800 ${wide ? 'col-span-2' : ''}`}
    >
      <p className="text-sm text-mono-500">{label}</p>
      <p className="mt-0.5 text-xl font-semibold text-mono-900 dark:text-mono-50">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-mono-500">{hint}</p>}
    </div>
  )
}

/**
 * Daily issued and returned, as paired bars.
 *
 * Scaled to the busiest day rather than a fixed maximum, so a quiet week still
 * shows shape. A day with nothing keeps a hairline so the axis reads as a
 * timeline rather than as gaps.
 */
function ActivityChart({ activity }: { activity: MerchantStats['activity'] }) {
  const peak = Math.max(1, ...activity.map((d) => Math.max(d.issued, d.redeemed)))

  return (
    <div className="flex h-32 items-end gap-px" role="img" aria-label="Daily voucher activity">
      {activity.map((day) => (
        <div key={day.day} className="flex h-full flex-1 items-end justify-center gap-px">
          <span
            className="w-full rounded-t-sm bg-mono-900 dark:bg-mono-50"
            style={{ height: `${Math.max(1, (day.issued / peak) * 100)}%` }}
          />
          <span
            className="w-full rounded-t-sm bg-green-600"
            style={{ height: `${Math.max(1, (day.redeemed / peak) * 100)}%` }}
          />
        </div>
      ))}
    </div>
  )
}
