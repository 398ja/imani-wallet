import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  MinusCircle,
  ReceiptText,
  type LucideIcon,
} from 'lucide-react'

import {
  Button,
  Screen,
  BackLink,
  PageHeader,
  EmptyRow,
  HistoryListItem,
  Panel,
  ListSection,
  DetailRow,
  RawDetails,
  Centered,
  Pagination,
  usePagination,
  Switch,
  SegmentedControl,
  Tag,
  TagList,
  FilterArea,
  NO_MATCH,
} from '../components/ui'
import { present } from '../lib/detailRows'
import { useVoucherLedgerStatus, type VoucherLedgerState } from '../hooks/useVoucherLedgerStatus'
import { CardReferenceMark, CopyReferenceButton, PaymentReferenceBlock } from '../components/PaymentReference'
import { cardReferenceOf } from '../lib/paymentReference'
import { CardPaymentBadge, CardPaymentNotice } from '../components/CardPaymentBadge'
import { DisputeEvidencePanel } from '../components/DisputeAlert'
import { useStallCardPaymentState } from '../hooks/useCardPaymentState'
import { onWalletChanged } from '../lib/wallet'
import { handlerFor } from '../lib/terminalAttribution'
import { onRosterView } from '../lib/terminalRoster'
import { collectTillSalesForOwner } from '../lib/tillSalesNet'
import { repairedTransactions } from '../lib/redemptionLedger'
import type { WalletTransaction } from '../lib/transactions'
import { entryKey, groupHistory } from '../lib/historyGroups'
import { claimEntries, pageOf, parsePage, recentClaims } from '../lib/voucherClaims'
import { expiringSoon } from '../lib/stats'
import { formatDate, formatFace } from '../lib/format'
import {
  isVoucherIssuance,
  issuedVoucher,
  issuedVouchers,
  type VoucherRecord,
} from '../lib/issuedVoucher'
import { cashbackClaimLabel, checkCashlinks, refreshCashbackClaims } from '../lib/cashbackVouchers'
import {
  filterVouchers,
  loadVoucherFilters,
  paidByOf,
  saveVoucherFilters,
  segmentCounts,
  voucherKindOf,
  type VoucherFilters,
} from '../lib/voucherFilters'
import {
  DEFAULT_TRANSACTION_FILTERS,
  entryCounts,
  entryPaidBy,
  filterEntries,
  type TransactionFilters,
} from '../lib/transactionFilters'
import { ClaimedPie } from '../components/ui/ClaimedPie'
import { claimedMap, claimedPercent, pieExpiry } from '../lib/claimedPie'
import {
  describeRail,
  describeWarrant,
  describeAttestation,
  describeCashbackKind,
  describeCashbackClaim,
  describeUnderstatedSale,
  type EvidenceLine,
  type EvidenceTone,
} from '../lib/issuedVoucherWording'

/**
 * The merchant's two history screens.
 *
 * Both read the SAME store — this wallet's own transaction rows — and differ
 * only in the filter, which is why they share a file:
 *
 * - **Transactions** is everything: coupons issued out (written by
 *   `issueAndDeliver`) and coupons taken in as payment (written by the receive
 *   pipeline when a customer pays a Redeem request).
 * - **Issued coupons** is the outgoing half, shown per coupon rather than per
 *   movement, with the expiry the customer will see.
 *
 * Not backed by `GET /api/v1/portal/vouchers`, which looks like the obvious
 * source for the second one and is not — see `buildIssueTransaction` in
 * lib/transactions.ts for what that endpoint actually lists and why coupons from
 * the Sell flow are absent from it.
 */

/**
 * Newest first, and only what this wallet wrote.
 *
 * `loadedAt` comes back with the rows rather than being read at render time.
 * `Date.now()` in a render body is impure — React may re-render at any moment,
 * and a row could silently flip to "expired" mid-interaction with nothing having
 * changed. Captured once per load, it moves only when the data does.
 */
function useMerchantTransactions() {
  const [state, setState] = useState<{
    transactions: WalletTransaction[]
    loadedAt: number
    /** The local read threw. Rows are empty; a screen that can say so does. */
    failed?: boolean
  } | null>(null)

  useEffect(() => {
    const load = async () => {
      // Repaired (#145): the claimed figure must read the same rows the
      // till's ceiling does, or the two disagree about what is left.
      try {
        const rows = await repairedTransactions()
        setState({ transactions: rows.sort((a, b) => b.at - a.at), loadedAt: Date.now() })
      } catch (err) {
        console.warn('[merchant] could not read transactions', err)
        setState({ transactions: [], loadedAt: Date.now(), failed: true })
      }
    }
    load()
    // Live for the same reason every other list here is: a redemption landing by
    // DM while the screen is open must appear without a refresh.
    return onWalletChanged(load)
  }, [])

  return state
}

function ListFrame({
  title,
  subtitle,
  header,
  children,
  footer,
  back = { to: '/', label: 'Till' },
}: {
  title: string
  subtitle: string
  /**
   * Controls that filter the list, between the heading and the list itself.
   *
   * Above rather than below, because a filter changes what the rows ARE: a
   * reader who meets the list first has already read it under an assumption
   * the control would have corrected.
   */
  header?: React.ReactNode
  children: React.ReactNode
  /** The pagination strip, outside the bordered list it controls. */
  footer?: React.ReactNode
  /**
   * Where "back" goes, which is not the same for every list here.
   *
   * The back link names the screen you came FROM, so it has to follow the way
   * in: the transaction and issued-voucher lists are opened from the till, and
   * the expiring list only exists as the dashboard's "See all". Sending that
   * one to the till would strand a merchant who was reading their dashboard —
   * the wayfinding rule this app's BackLink already follows everywhere else.
   */
  back?: { to: string; label: string }
}) {
  return (
    <Screen>
      <BackLink to={back.to} label={back.label} />
      <PageHeader title={title} subtitle={subtitle} />
      {header}
      <div className="divide-y divide-mono-200 overflow-hidden rounded-2xl border border-mono-200 dark:divide-mono-800 dark:border-mono-800">
        {children}
      </div>
      {footer}
    </Screen>
  )
}

/** Everything that moved, both directions. */
export function MerchantTransactionsPage() {
  const transactions = useMerchantTransactions()?.transactions ?? null
  // One line per payment, as on the customer's list (#106). Display only: the
  // claims and request settlement read the flat rows, never these entries.
  const entries = useMemo(() => (transactions ? groupHistory(transactions) : null), [transactions])
  // Direction and Paid by, as on the Vouchers list (#724). Not remembered: this list never was
  // filtered before, and opening it on everything is the behaviour merchants know.
  const [filters, setFilters] = useState<TransactionFilters>(DEFAULT_TRANSACTION_FILTERS)
  const shown = useMemo(() => (entries ? filterEntries(entries, filters) : null), [entries, filters])
  const counts = useMemo(() => entryCounts(entries ?? [], filters), [entries, filters])
  // Paid by only says something when a sale here does: a control that changes nothing is noise.
  const anyRail = useMemo(() => (entries ?? []).some((e) => entryPaidBy(e) !== undefined), [entries])
  const { visible, page, pageCount, setPage } = usePagination(shown ?? [])
  const navigate = useNavigate()
  const choose = (next: TransactionFilters) => {
    setFilters(next)
    setPage(1)
  }

  return (
    <ListFrame
      title="Transactions"
      // Spec 049: the owner checks a customer's receipt where they already look for "did this person
      // pay me?", on a scanner of its own, so a receipt is never taken for the customer on Sell.
      // This route is the owner's alone (App.tsx), and checking moves nothing, so it is never gated
      // or disabled.
      header={
        <>
          <Button variant="outline" className="mb-4 w-full" onClick={() => navigate('/receipts/scan')}>
            <ReceiptText className="mr-2 h-5 w-5" aria-hidden /> Check a receipt
          </Button>
          {entries !== null && entries.length > 0 && (
            <FilterArea
              controls={
                <>
                  <SegmentedControl
                    label="Direction"
                    value={filters.direction}
                    onChange={(direction) => choose({ ...filters, direction })}
                    options={[
                      { value: 'all', label: 'All', count: counts.direction.all },
                      { value: 'in', label: 'Money in', count: counts.direction.in },
                      { value: 'out', label: 'Money out', count: counts.direction.out },
                    ]}
                  />
                  {anyRail && (
                    <SegmentedControl
                      label="Paid by"
                      value={filters.paid}
                      onChange={(paid) => choose({ ...filters, paid })}
                      options={[
                        { value: 'all', label: 'All', count: counts.paid.all },
                        { value: 'card', label: 'Card', count: counts.paid.card },
                        { value: 'counter', label: 'At the counter', count: counts.paid.counter },
                      ]}
                    />
                  )}
                </>
              }
            />
          )}
        </>
      }
      // Follows the filters, as on Vouchers: the heading counts what the list shows.
      subtitle={
        shown === null
          ? 'Loading…'
          : `${shown.length} ${shown.length === 1 ? 'entry' : 'entries'}`
      }
      footer={<Pagination page={page} pageCount={pageCount} onPage={setPage} />}
    >
      {transactions === null ? (
        <EmptyRow>Loading…</EmptyRow>
      ) : transactions.length === 0 ? (
        <EmptyRow>Nothing yet. Sales and redemptions show up here.</EmptyRow>
      ) : shown !== null && shown.length === 0 ? (
        <EmptyRow>{NO_MATCH}</EmptyRow>
      ) : (
        // The same row component the customer screens use, so a movement looks
        // identical wherever it is listed; the merchant's tags ride in its slot.
        // Keyed by the filter too, so a switch cross-fades the new set in.
        visible.map((entry) => {
          const paidBy = entryPaidBy(entry)
          return (
            <div key={`${filters.direction}:${filters.paid}:${entryKey(entry)}`} className="swap-in">
              <HistoryListItem
                entry={entry}
                tags={paidBy ? <TagList><PaidTag paidBy={paidBy} /></TagList> : undefined}
              />
            </div>
          )
        })
      )}
    </ListFrame>
  )
}

/**
 * The vouchers this merchant put into circulation.
 *
 * **Live ones by default, expired ones on request.** A merchant opens this
 * screen to see what is still out there — the claims customers can walk in
 * with — and a list led by last year's lapsed coupons buries that. But expired
 * vouchers cannot simply be absent either: the customer most likely to present
 * one at a counter is the customer holding one that has run out, and a
 * merchant who cannot find it has no way to see what it was worth or whether
 * any of it was ever claimed.
 *
 * So the filter is a switch rather than a second screen. One list, one place
 * to look, and the default answers the common question without hiding the
 * uncommon one. The count in the subtitle follows the switch, because a
 * heading that counted a set the list is not showing is the kind of quiet
 * disagreement that makes a merchant distrust the whole screen.
 */
export function IssuedCouponsPage({ stallPubkey }: { stallPubkey?: string } = {}) {
  const state = useMerchantTransactions()
  // A till's sales arrive by DM (#160 phase 6, wallet#202): look for new ones whenever this list
  // opens, so a sale made on a till shows here without a re-login.
  useEffect(() => {
    if (stallPubkey) void collectTillSalesForOwner(stallPubkey)
  }, [stallPubkey])
  // The till names come from the roster, which the login sync may merge in after this list opened
  // (on a restored phone, #160 phase 6 E4): re-render when it does.
  const [, setRosterRev] = useState(0)
  useEffect(() => {
    if (!stallPubkey) return
    return onRosterView((stall) => {
      if (stall === stallPubkey) setRosterRev((n) => n + 1)
    })
  }, [stallPubkey])
  const [includeExpired, setIncludeExpired] = useState(false)
  // Type and Paid by (Option A). Remembered per stall; see `voucherFilters.ts` for how a row's
  // payment is read and why a row that does not say appears under "All" only.
  const [filters, setFilters] = useState<VoucherFilters>(() => loadVoucherFilters(stallPubkey))

  // Recomputed only when the rows or the filter change, which is a cost
  // saving and NOT a correctness guard.
  //
  // Worth saying plainly, because the tempting reason to memo here is wrong:
  // `usePagination` keeps `page` in `useState` and clamps it against
  // `pageCount`, so a fresh array identity does not move anybody off their
  // page. What it does buy is not re-running a filter and a sort over a
  // history that can hold hundreds of issuances on every unrelated render.
  const unfiltered = useMemo(
    () =>
      state === null
        ? null
        : issuedVouchers(state.transactions, { now: state.loadedAt, includeExpired }),
    [state, includeExpired],
  )
  // The list, the heading and the counts on each segment all read from this one set, so the
  // heading can never count rows the list is not showing.
  const issued = useMemo(
    () => (unfiltered === null ? null : filterVouchers(unfiltered, filters)),
    [unfiltered, filters],
  )
  const counts = useMemo(() => segmentCounts(unfiltered ?? [], filters), [unfiltered, filters])
  const filtering = filters.type !== 'all' || filters.paid !== 'all'

  const { visible, page, pageCount, setPage } = usePagination(issued ?? [])

  const choose = (next: VoucherFilters) => {
    setFilters(next)
    saveVoucherFilters(stallPubkey, next)
    setPage(1)
  }

  // Claimed so far, per voucher, from the SAME join the voucher screen sums
  // (`isClaim`), so the pie on a row and the bar behind it cannot disagree.
  // Only the visible page is summed: a page is a handful of rows, the
  // history can be hundreds.
  const claimedByRow = useMemo(
    () => claimedMap(state?.transactions, visible),
    [state, visible],
  )

  // Once per opening, not on every reload. The status write-back fires the
  // wallet's change event, which reloads `state`, so without the ref one
  // refresh would trigger the next. Only open cashback rows are asked.
  const refreshed = useRef(false)
  useEffect(() => {
    if (state === null || refreshed.current) return
    refreshed.current = true
    // No stall key (a page opened outside a stall): refresh, with nobody to file the time under.
    if (stallPubkey) void checkCashlinks(stallPubkey, state.transactions)
    else void refreshCashbackClaims(state.transactions)
  }, [state, stallPubkey])

  // How many are being left out, so the switch says what turning it on buys.
  // Computed rather than inferred from the two list lengths, which would be
  // zero whenever the switch is already on and leave the label saying nothing.
  const expiredCount =
    state === null
      ? 0
      : state.transactions.filter(
          (tx) =>
            isVoucherIssuance(tx) &&
            Boolean(tx.voucherId) &&
            tx.expiresAt !== undefined &&
            tx.expiresAt <= state.loadedAt,
        ).length

  return (
    <ListFrame
      title="Vouchers"
      subtitle={
        issued === null
          ? 'Loading…'
          : `${issued.length} ${issued.length === 1 ? 'voucher' : 'vouchers'}` +
            (includeExpired ? '' : ' still valid')
      }
      header={
        <FilterArea
          controls={
            <>
            <SegmentedControl
              label="Type"
              value={filters.type}
              onChange={(type) => choose({ ...filters, type })}
              options={[
                { value: 'all', label: 'All', count: counts.type.all },
                { value: 'voucher', label: 'Vouchers', count: counts.type.voucher },
                { value: 'cashlink', label: 'Cashlinks', count: counts.type.cashlink },
              ]}
            />
            <SegmentedControl
              label="Paid by"
              value={filters.paid}
              onChange={(paid) => choose({ ...filters, paid })}
              options={[
                { value: 'all', label: 'All', count: counts.paid.all },
                { value: 'card', label: 'Card', count: counts.paid.card },
                { value: 'counter', label: 'At the counter', count: counts.paid.counter },
              ]}
            />
            </>
          }
        >
        {/* Rendered only when there ARE expired vouchers. A switch that changes
            nothing teaches a merchant that this control does nothing, and its
            presence is itself the signal that there is something behind it. */}
        {expiredCount > 0 ? (
          <div>
            <Switch
              label="Include expired"
              hint={`${expiredCount} ${expiredCount === 1 ? 'voucher has' : 'vouchers have'} run out`}
              checked={includeExpired}
              onChange={(next) => {
                setIncludeExpired(next)
                // Back to the first page: the list underneath is a different
                // set now, and page 3 of the old one is page 3 of nothing in
                // particular.
                setPage(1)
              }}
            />
          </div>
        ) : null}
        </FilterArea>
      }
      footer={<Pagination page={page} pageCount={pageCount} onPage={setPage} />}
    >
      {issued === null ? (
        <EmptyRow>Loading…</EmptyRow>
      ) : issued.length === 0 && filtering && unfiltered !== null && unfiltered.length > 0 ? (
        <EmptyRow>{NO_MATCH}</EmptyRow>
      ) : issued.length === 0 ? (
        <EmptyRow>
          {expiredCount > 0 && !includeExpired
            ? 'Nothing still valid. Turn on “Include expired” to see the ones that have run out.'
            : 'None yet. Vouchers you sell and Cashlinks you create show up here.'}
        </EmptyRow>
      ) : (
        visible.map((tx) => (
          <IssuedCouponRow
            // Keyed by the filter too, so a switch cross-fades the new set in rather than
            // snapping it (`swap-in`, opacity only, which reduced motion keeps).
            key={`${filters.type}:${filters.paid}:${tx.id}`}
            tx={tx}
            now={state?.loadedAt ?? 0}
            claimedMinor={claimedByRow.get(tx.id) ?? 0}
            stallPubkey={stallPubkey}
            tags
          />
        ))
      )}
    </ListFrame>
  )
}

/**
 * Every voucher about to run out, soonest first.
 *
 * The dashboard shows the three most urgent and links here for the rest. This
 * is the same set from the same function — `expiringSoon` — rather than a
 * second filter written to match, because two definitions of "expiring soon"
 * that drift apart would have the dashboard's count disagreeing with the list
 * it links to.
 *
 * Already-expired vouchers are absent, which is `expiringSoon`'s rule and the
 * right one: nothing can be done about them, and mixing them in buries the ones
 * a merchant could still ring a customer about. They are in "Issued vouchers",
 * marked expired.
 */
export function ExpiringVouchersPage() {
  const state = useMerchantTransactions()
  const expiring =
    state === null ? null : expiringSoon(state.transactions, { now: state.loadedAt })
  const { visible, page, pageCount, setPage } = usePagination(expiring ?? [])
  const claimedByRow = useMemo(
    () => claimedMap(state?.transactions, visible),
    [state, visible],
  )

  return (
    <ListFrame
      title="Expiring soon"
      subtitle={
        expiring === null
          ? 'Loading…'
          : `${expiring.length} ${expiring.length === 1 ? 'voucher' : 'vouchers'} within 7 days`
      }
      // Reached only from the dashboard's "See all".
      back={{ to: '/merchant/dashboard', label: 'Dashboard' }}
      footer={<Pagination page={page} pageCount={pageCount} onPage={setPage} />}
    >
      {expiring === null ? (
        <EmptyRow>Loading…</EmptyRow>
      ) : expiring.length === 0 ? (
        // Reachable by typing the URL or by keeping the tab open until the last
        // one lapses, so it needs a real answer rather than an empty box.
        <EmptyRow>Nothing expiring in the next 7 days.</EmptyRow>
      ) : (
        // The same row as the issued list: an expiring voucher IS an issued
        // voucher, and its row already leads with the expiry date.
        visible.map((tx) => (
          <IssuedCouponRow
            key={tx.id}
            tx={tx}
            now={state?.loadedAt ?? 0}
            claimedMinor={claimedByRow.get(tx.id) ?? 0}
          />
        ))
      )}
    </ListFrame>
  )
}

/**
 * One issued voucher, in full: what it was worth, what has come back against
 * it, and what stands behind it.
 *
 * Built from the issuance transaction rather than a voucher row, because the
 * merchant does not hold this coupon — they gave it away, and `getVoucherRow`
 * would find nothing. The transaction IS the merchant's copy of the coupon; see
 * `buildIssueTransaction`.
 *
 * Addressed by voucher id, which is the coupon's own identity and what the
 * customer's copy carries too.
 *
 * **It reads the WHOLE history rather than one row**, which is the change that
 * makes this screen answer the question it is opened with. "How much of this
 * has been claimed" is a sum over every incoming row sharing the voucher id —
 * a coupon is spent down rather than used up, so one issuance legitimately has
 * several claims against it — and a single-row fetch can only ever answer what
 * was issued. See `issuedVoucher.ts` for the join.
 */
export function IssuedCouponPage({ pubkey }: { pubkey: string }) {
  const { voucherId = '' } = useParams()
  const state = useMerchantTransactions()

  const voucher = useMemo(
    () =>
      state === null
        ? undefined
        : issuedVoucher(state.transactions, voucherId, {
            now: state.loadedAt,
            // The STALL's key. Warrants are signed by the stall and `issuerId`
            // names it, so checking against anything else — the ledger key in
            // particular — would report every honest sale as a mismatch.
            stallPubkey: pubkey,
          }),
    [state, voucherId, pubkey],
  )

  if (state === null) return <Centered>Loading…</Centered>
  // "Not in my records", never "not issued": a coupon sold on another terminal
  // is not in this history either, and neither is one from a device whose
  // records have not been restored yet.
  if (voucher === undefined) return <Centered>No record of this voucher.</Centered>

  return <VoucherRecordDetail voucher={voucher} stallPubkey={pubkey} />
}

/**
 * Every claim against one voucher, behind the voucher screen's "See all claims".
 *
 * Folded by bundle like History and paged at 21 RECORDS (one record = one displayed row: a
 * single claim or one folded bundle). The page lives in `?page=N`, so back, refresh and a
 * shared link all land on the same page. Reads the same one local list the voucher screen
 * does: no fetch per row, no fetch per page.
 */
export function VoucherClaimsPage({ pubkey }: { pubkey: string }) {
  const { voucherId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const state = useMerchantTransactions()
  const page = parsePage(params.get('page'))

  const voucher = useMemo(
    () =>
      state === null || state.failed
        ? undefined
        : issuedVoucher(state.transactions, voucherId, { now: state.loadedAt, stallPubkey: pubkey }),
    [state, voucherId, pubkey],
  )
  const entries = useMemo(() => (voucher ? claimEntries(voucher.claims) : []), [voucher])
  const paged = pageOf(entries, page)

  const back = `/merchant/coupon/${encodeURIComponent(voucherId)}`
  // Push, not replace: each page is a place, and Back should step through them.
  const goTo = (to: number) => setParams(to <= 1 ? {} : { page: String(to) })

  const money = (minor: number) =>
    voucher ? formatFace(minor, { unit: voucher.row.unit, decimals: voucher.row.decimals }) : ''

  let body: React.ReactNode
  if (state === null) {
    body = (
      <div role="status" aria-live="polite">
        <EmptyRow>Loading claims…</EmptyRow>
      </div>
    )
  } else if (state.failed) {
    body = (
      <div role="alert">
        <EmptyRow>These records could not be read. Close and reopen this screen to try again.</EmptyRow>
      </div>
    )
  } else if (voucher === undefined) {
    body = <EmptyRow>No record of this voucher.</EmptyRow>
  } else if (entries.length === 0) {
    body = <EmptyRow>No claims yet. Each time a customer spends this voucher it shows up here.</EmptyRow>
  } else if (paged.outOfRange) {
    body = (
      <div className="p-4">
        <p className="text-sm text-mono-500">
          There is no page {page}. This voucher has {paged.pageCount} {paged.pageCount === 1 ? 'page' : 'pages'} of claims.
        </p>
        <button
          type="button"
          onClick={() => goTo(paged.pageCount)}
          className="pressable mt-3 inline-flex min-h-11 items-center rounded-xl border border-mono-200 px-4 text-sm font-medium text-mono-900 dark:border-mono-800 dark:text-mono-50"
        >
          Go to the last page
        </button>
      </div>
    )
  } else {
    body = paged.visible.map((entry) => <HistoryListItem key={entryKey(entry)} entry={entry} />)
  }

  const subtitle =
    voucher && entries.length > 0
      ? `${entries.length} ${entries.length === 1 ? 'claim' : 'claims'}`
      : undefined

  return (
    <Screen>
      <BackLink to={back} label="Voucher" />
      <PageHeader title="Claims" subtitle={subtitle} />
      {/* The same panel as the voucher screen (face value, claimed against it), plus the id,
          so the list below is read against the voucher it belongs to. */}
      {voucher ? (
        <Panel className="mb-6 p-5">
          <p className="text-amount text-mono-900 dark:text-mono-50">{money(voucher.row.amount)}</p>
          <p className="truncate font-mono text-xs text-mono-500">
            <span className="sr-only">Voucher id </span>
            {voucher.row.voucherId}
          </p>
          <ClaimedBar
            claimedMinor={voucher.claimedMinor}
            outstandingMinor={voucher.outstandingMinor}
            faceMinor={voucher.row.amount}
            expired={voucher.expired}
            money={money}
          />
        </Panel>
      ) : null}
      <section aria-label="Claims against this voucher">
        <div
          // Re-keyed per page so the new rows fade in where the old ones were (`expand-row` is
          // already reduced to nothing under prefers-reduced-motion).
          key={paged.page}
          className="expand-row divide-y divide-mono-200 overflow-hidden rounded-2xl border border-mono-200 dark:divide-mono-800 dark:border-mono-800"
        >
          {body}
        </div>
      </section>
      {!paged.outOfRange && voucher ? (
        <Pagination page={paged.page} pageCount={paged.pageCount} onPage={goTo} label="Claims pages" />
      ) : null}
    </Screen>
  )
}

/** Exported for its page test; routed through `IssuedCouponPage`. */
export function VoucherRecordDetail({ voucher, stallPubkey }: { voucher: VoucherRecord; stallPubkey?: string }) {
  const { row, expired, claimedMinor, outstandingMinor, claims } = voucher
  // What the public ledger says (#310). The stall is the voucher's issuerId.
  const ledger = describeLedger(useVoucherLedgerStatus(stallPubkey, row.voucherId))
  const money = (minor: number) => formatFace(minor, { unit: row.unit, decimals: row.decimals })
  const claimEntriesAll = useMemo(() => claimEntries(claims), [claims])
  const recent = recentClaims(claimEntriesAll)

  const rail = describeRail(voucher.rail)
  // A sale that is signed for more than reached the customer reads as that,
  // in figures, rather than as a signature that does not hold (#462).
  const warrant = voucher.shortfall
    ? describeUnderstatedSale(voucher.shortfall, money)
    : describeWarrant(voucher.warrantVerdict)
  const attestation = describeAttestation(voucher.attestationVerdict)
  // imani-wallet#277: a card sale the stall refunded or that is disputed, from payment-adapter.
  const cardPayment = useStallCardPaymentState(stallPubkey, {
    ref: voucher.rail.kind === 'card' ? voucher.rail.reference : undefined,
    voucherId: row.voucherId,
  })

  return (
    <Screen>
      {/* The list this voucher lives on, which is now the way in — from the
          menu, from the dashboard's expiring section, or from a sibling. The
          transaction it came from is still reachable, one row down. */}
      <BackLink to="/merchant/coupons" label="Vouchers" />

      {/*
        The face value and what has become of it, as ONE panel.

        They were two — a hero with the amount, then a list section of two
        label/value rows — and splitting them made the reader do the
        arithmetic that is the whole question. "500 of 2,000 claimed" is a
        single fact about a single coupon, so it is a single surface, with the
        proportion drawn rather than described. Simplicity in the sense the
        principle actually means: fewer things standing between a merchant and
        the answer, not fewer pixels.

        The face value keeps the hero treatment and the claimed figure sits
        under it in the body size, because the coupon's worth is what a
        customer will say out loud at the counter and what every other screen
        leads with. Breaking that would cost the spatial consistency of the
        amount always being the biggest thing on a record.
      */}
      <Panel className="mb-6 p-5">
        <p className="text-amount text-mono-900 dark:text-mono-50">{money(row.amount)}</p>
        <p className="truncate text-sm text-mono-500">{row.memo || 'Voucher issued'}</p>
        {cashbackClaimLabel(row) ? (
          <p className="text-sm text-mono-500">Cashlink · {cashbackClaimLabel(row)}</p>
        ) : null}

        <ClaimedBar
          claimedMinor={claimedMinor}
          outstandingMinor={outstandingMinor}
          faceMinor={row.amount}
          expired={expired}
          money={money}
        />
      </Panel>

      <CardPaymentNotice state={cardPayment} money={money} audience="stall" />
      <DisputeEvidencePanel
        state={cardPayment}
        redemptions={claims.map((c) => ({ at: c.at, amountWords: money(c.amount) }))}
      />

      {/*
        The movements themselves, so the total above can be checked rather than
        only believed. Present only when there are any: an empty box under a
        "0.00 claimed" line says the same thing twice, and the line above
        already answers it.
      */}
      {/*
        Folded by bundle exactly as History is (#106, #661) and capped at the
        newest three records, a bundle counting as one. The rest is a page of
        its own rather than an ever-longer screen: this one is about the
        voucher, and its claims are the evidence, not the subject.
      */}
      {recent.visible.length > 0 ? (
        <ListSection
          title={claimEntriesAll.length === 1 ? 'Claim' : 'Recent claims'}
          action={
            recent.hasMore ? (
              <Link
                to={`/merchant/coupon/${encodeURIComponent(row.voucherId ?? '')}/claims`}
                className="pressable -my-2 inline-flex min-h-11 items-center text-sm text-mono-500 hover:text-mono-900 dark:hover:text-mono-50"
              >
                See all claims ({claimEntriesAll.length})
              </Link>
            ) : undefined
          }
        >
          {recent.visible.map((entry) => (
            <HistoryListItem key={entryKey(entry)} entry={entry} />
          ))}
        </ListSection>
      ) : null}

      <ListSection title="Voucher">
        {present<React.ReactNode>([
          /*
            Expiry only. Whether the customer has spent what is left is not
            knowable from here beyond what came back to this device, and the
            claimed figure above is the honest version of that question.

            Carries the SAME red pie the list row shows, because a merchant
            arrives here by tapping that row and the mark they tapped has to
            be the mark they land on. A state that is loud on one screen and a
            plain word on the next reads as two different states — the spatial
            consistency rule applied to iconography rather than to motion.
          */
          [
            'Status',
            expired ? (
              <span className="flex items-center gap-1.5 text-mono-900 dark:text-mono-50">
                Expired
                <span className="flex shrink-0" aria-hidden="true">
                  <ClaimedPie
                    percent={claimedPercent(claimedMinor, row.amount)}
                    tone="urgent"
                    className="h-[1em] w-[1em]"
                  />
                </span>
              </span>
            ) : (
              'Issued'
            ),
          ],
          ['Issued', formatDate(row.at)],
          // Kept even when absent, unlike the rest: "expires 3 Sep" and "never
          // expires" are different facts, and a missing row reads as the second.
          ['Expires', formatDate(row.expiresAt) || 'No expiry'],
          // No "Customer" row (C2B privacy): the buyer stays on the stored
          // record (`counterparty`) but is never shown to the stall.
          ['Voucher id', row.voucherId],
        ]).map(([label, value]) => (
          <DetailRow key={label} label={label} value={value} />
        ))}
        {/*
          The movement this coupon came from, as a LINK rather than as an id.

          The two screens are a pair — a voucher and the transaction that put
          it into the world — and that pairing used to be the way in: the
          detail screen was reached from the transaction, and its back arrow
          went there. Now the voucher is reached from its own list, so without
          this the transaction became unreachable from the record it belongs
          to, and the id underneath was a string to read rather than somewhere
          to go.
        */}
        <Link
          to={`/transaction/${encodeURIComponent(row.id)}`}
          className="flex items-center justify-between gap-4 p-4 press-row"
        >
          <span className="shrink-0 text-sm text-mono-500">Transaction</span>
          <span className="flex min-w-0 items-center gap-1 text-right text-mono-900 dark:text-mono-50">
            {row.type === 'cashback' ? 'The Cashlink this came from' : 'The sale this came from'}
            <ChevronRight className="h-4 w-4 shrink-0 text-mono-400" />
          </span>
        </Link>
      </ListSection>

      {/*
        The evidence, as three separate lines that are never collapsed.

        They answer three different questions — how it was paid for, whether
        this stall authorised issuing it, and whether the customer said money
        arrived — and merging any two would let a merchant read authorisation
        as proof of payment. `reconcileIssuance.ts` keeps the same separation
        for the same reason.
      */}
      {/*
        "What stands behind this", not "How it was paid for".

        The old heading named only the first of its three rows, so the two
        under it read as answers to a question they were not answering — a
        warrant is about authorisation and an attestation is about a customer's
        word, neither of which is a payment method. A section heading that
        over-claims is worse than a vague one: it tells the reader they have
        understood when they have not.
      */}
      <ListSection title="What stands behind this">
        {/* A cashback is not a Sell sale (#155): no rail, no customer
            receipt. What it is, whether it was claimed, and who signed.
            "Claimed", not "Collected": the word the list, the portal and the
            issue use, and not a near-twin of the Sell "Not collected". */}
        {row.type === 'cashback' ? (
          <>
            <EvidenceRow label="What it is" line={describeCashbackKind()} />
            <EvidenceRow
              label="Claimed"
              line={describeCashbackClaim(
                { status: row.cashbackStatus, claimedAt: row.claimedAt, expired },
                formatDate,
              )}
            />
            <EvidenceRow label="Authorised" line={warrant} />
          </>
        ) : (
          <>
            <EvidenceRow label="Paid" line={rail} />
            {/* The processor's id, copyable and beside the amount and date a
                merchant on an Express dashboard needs to find it (#267). */}
            {voucher.rail.kind === 'card' && voucher.rail.reference ? (
              <PaymentReferenceBlock
                reference={voucher.rail.reference}
                amount={money(row.amount)}
                date={formatDate(row.at)}
              />
            ) : null}
            <EvidenceRow label="Authorised" line={warrant} />
            <EvidenceRow label="Customer receipt" line={attestation} />
          </>
        )}
        {/* Both kinds: a cashback is a voucher the platform issues too, so it
            has a ledger entry like a sale's. Nothing when the ledger is off. */}
        {ledger ? <EvidenceRow label="Public ledger" line={ledger} /> : null}
      </ListSection>

      {/*
        The rest of the sale, when there was more than this coupon.

        One Sell action can mint several coupons — a large face value is split
        server-side — and a merchant holding one wants to know which sale it
        came from and whether the rest is accounted for. Absent for the
        ordinary single-coupon sale, which is its own whole sale and needs no
        section saying so.
      */}
      {voucher.sale.length > 1 ? (
        <ListSection title="The rest of this sale">
          {!voucher.saleComplete ? (
            <EmptyRow>
              Some coupons from this sale are missing from these records. That can mean a sale
              that failed part-way, or history restored in pieces — worth checking against the
              customer.
            </EmptyRow>
          ) : null}
          {voucher.sale
            .filter((part) => part.voucherId !== row.voucherId)
            .map((part) => (
              <Link
                key={part.id}
                to={`/merchant/coupon/${encodeURIComponent(part.voucherId ?? '')}`}
                className="flex items-center gap-3 p-4 press-row"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-mono-900 dark:text-mono-50">
                    {part.memo || 'Voucher issued'}
                  </p>
                  <p className="truncate text-sm text-mono-500">Issued {formatDate(part.at)}</p>
                </div>
                <p className="shrink-0 text-right text-mono-900 dark:text-mono-50">
                  {formatFace(part.amount, { unit: part.unit, decimals: part.decimals })}
                </p>
                <ChevronRight className="h-4 w-4 shrink-0 text-mono-400" />
              </Link>
            ))}
        </ListSection>
      ) : null}

      <RawDetails
        entries={present<React.ReactNode>([
          ['Raw type', row.type],
          // The link back to the movement, in the record itself rather than
          // only in the nav — this is the pairing the two screens are built on.
          ['Transaction id', row.id],
          // The customer is named above as a person (#324). The raw key that
          // used to sit here as "Customer pubkey" was the one place a merchant
          // saw it, and nobody matches a sale by reading 64 characters.
          ['Face decimals', String(row.decimals)],
          ['Unit', row.unit],
          // The sale's own identity, from inside the signature. It is what
          // groups the parts of a split sale and what a customer's receipt
          // binds to, so it is the handle for matching the two by hand.
          [
            'Sale nonce',
            voucher.warrant.state === 'present' ? voucher.warrant.saleNonce : undefined,
          ],
          // The signed bytes themselves, so a merchant's own record can be
          // re-checked by something that is not this app. Without them the
          // verification above is one more thing to take on trust.
          ['Issuance warrant', row.issuanceWarrant],
          ['Customer attestation', row.cashAttestation],
        ])}
      />
    </Screen>
  )
}

/**
 * How much of a coupon has come home, drawn rather than described.
 *
 * ## Why a bar at all
 *
 * "500 claimed" and "1,500 outstanding" as two rows make the reader hold two
 * numbers and a face value in their head to answer the question they opened
 * the screen with. A proportion is the one thing a bar says faster than a
 * sentence, and this is a genuine proportion of a known whole — not a
 * decorative gauge over an invented maximum.
 *
 * ## Never the only signal
 *
 * Both figures are written out underneath, at full precision and in the
 * coupon's own currency. The bar is the fast path; the words are the fact.
 * That ordering is the same one `ValidationBadge` sets out, and it is what
 * keeps this readable with a screen reader, in bright sun, and for anyone who
 * cannot separate the two fills by colour.
 *
 * `aria-hidden` on the bar itself for exactly that reason: it restates the
 * figures beside it, and a screen reader announcing a decorative
 * approximation of a number it is about to read exactly is noise.
 */
function ClaimedBar({
  claimedMinor,
  outstandingMinor,
  faceMinor,
  expired,
  money,
}: {
  claimedMinor: number
  outstandingMinor: number
  faceMinor: number
  expired: boolean
  money: (minor: number) => string
}) {
  // Guarded against a zero face value, which would be a 0/0 sale but is not
  // this component's business to report. Clamped at 100 because a coupon CAN
  // come back for more than one row recorded going out — see the floor on
  // `outstandingMinor` — and a bar overflowing its track would read as a
  // rendering fault rather than as the data oddity it is.
  // Shared with the list's pie, so a row reading 99% never lands on a full bar.
  const percent = claimedPercent(claimedMinor, faceMinor)

  return (
    <div className="mt-4">
      {/*
        A hairline track with a filled portion, not a chart. 6px is enough to
        read a proportion at a glance and small enough to stay subordinate to
        the amount above it, which is still the thing the eye lands on first.
      */}
      <div
        className="flex h-1.5 overflow-hidden rounded-full bg-mono-200 dark:bg-mono-800"
        aria-hidden="true"
      >
        <div
          // Green for value that has come home, the same green this app uses
          // for incoming money everywhere else — a claimed coupon and a
          // payment arriving are the same event from the stall's side, so they
          // speak with one voice.
          //
          // A width transition, so a claim landing by DM while the screen is
          // open GROWS the bar rather than teleporting it. 300ms on the curve
          // the rest of the app uses; `motion-reduce` drops the movement and
          // keeps the value, which is what the setting actually asks for.
          className="h-full rounded-full bg-green-600 transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="mt-2 flex items-baseline justify-between gap-4">
        <span className="text-sm text-mono-500">
          {/* The claimed figure leads, because it is the new fact. The face
              value is repeated as the denominator rather than left to the
              reader's memory of the line above — "of 2,000" is what makes the
              first number mean something. */}
          <span className="font-medium text-mono-900 dark:text-mono-50">
            {money(claimedMinor)}
          </span>{' '}
          claimed
        </span>
        {/*
          The remainder, in the merchant's own terms. An expired coupon's
          remainder is not a liability any more — nobody can walk in with it —
          so the word changes rather than the number being hidden: "lapsed"
          says what happened to the value, where "outstanding" would overstate
          what the stall still owes.
        */}
        <span className="text-right text-sm text-mono-500">
          {money(outstandingMinor)} {expired ? 'lapsed' : 'outstanding'}
        </span>
      </div>
      {/*
        What the figures above are counted from, said where they are read
        (#95, #97, ADR 0015). Small and grey: it qualifies the numbers, it is
        not a warning about them.
      */}
      <p className="mt-1 text-xs text-mono-500">
        As recorded on this device. Claims taken on your other devices show here once this one syncs.
      </p>
    </div>
  )
}

/**
 * The glyph and colour for each evidence tone.
 *
 * **Colour is never the only signal**, which is the rule `ValidationBadge`
 * states and the reason each tone carries its own SHAPE: a tick, a dash, a
 * warning triangle. The line still reads for anyone who cannot separate green
 * from grey from red, in sun at a stall, or in a greyscale screenshot.
 *
 * `neutral` is a MINUS rather than a question mark, and grey rather than
 * amber. "Nothing to check" is the resting state of most of a stall's history
 * — every sale before warrants shipped, every terminal sale, every sale with
 * no customer receipt — and a warning glyph on all of them would train a
 * merchant to skim the one row that matters.
 */
const EVIDENCE_TONE: Record<EvidenceTone, { Icon: LucideIcon; className: string }> = {
  confirmed: { Icon: CheckCircle2, className: 'text-green-600' },
  // mono-500, not mono-400: the same contrast floor ValidationBadge measured
  // for a non-text graphic carrying meaning.
  neutral: { Icon: MinusCircle, className: 'text-mono-500' },
  alarming: { Icon: AlertTriangle, className: 'text-red-500' },
}

/**
 * One line of evidence, with what it does and does not establish underneath.
 *
 * The caveat is on the screen rather than behind a tap, because every line
 * here is one a reader could take for more than it says — "signed by this
 * stall" reads as "and I was paid" to anyone not thinking about it. A sentence
 * costs a line of screen; the misreading costs a merchant a dispute.
 *
 * The glyph sits on the TRAILING edge beside its value, which is where this
 * app already puts the mark that qualifies a value (see the menu rows, and
 * `TransactionListItem`'s badge beside the label it qualifies). Leading-edge
 * glyphs would make three icons into a column the eye reads as a list of
 * statuses rather than as three separate answers.
 */
/** The public ledger's answer in the screen's voice; null when there is nothing to say. */
function describeLedger(state: VoucherLedgerState): EvidenceLine | null {
  switch (state.kind) {
    case 'off':
      return null
    case 'checking':
      return { label: 'Checking…', tone: 'neutral' }
    case 'issued':
      return { label: 'Recorded as issued', tone: 'confirmed' }
    case 'redeemed':
      return { label: 'Recorded as redeemed', tone: 'confirmed' }
    case 'revoked':
      return { label: 'Recorded as withdrawn', tone: 'alarming' }
    case 'none':
      return { label: 'No public record yet', tone: 'neutral' }
    case 'unavailable':
      return { label: 'Could not check right now', tone: 'neutral' }
  }
}

function EvidenceRow({ label, line }: { label: string; line: EvidenceLine }) {
  const { Icon, className: tone } = EVIDENCE_TONE[line.tone]

  return (
    <div className="p-4">
      <div className="flex items-baseline justify-between gap-4">
        <span className="shrink-0 text-sm text-mono-500">{label}</span>
        <span
          className={`flex min-w-0 items-baseline gap-1.5 text-right ${
            line.tone === 'alarming'
              ? 'font-medium text-red-600 dark:text-red-400'
              : 'text-mono-900 dark:text-mono-50'
          }`}
        >
          {line.label}
          {/* 1em, so the mark tracks the user's text size rather than
              shrinking into insignificance at large Dynamic Type settings. */}
          <Icon className={`h-[1em] w-[1em] shrink-0 self-center ${tone}`} aria-hidden="true" />
        </span>
      </div>
      {/* `leading-relaxed` because this is a sentence rather than a field:
          body copy wants looser leading than the dense label/value rows
          around it, which is the leading-tracks-size-inversely rule. */}
      {line.detail ? (
        <p className="mt-1 text-sm leading-relaxed text-mono-500">{line.detail}</p>
      ) : null}
    </div>
  )
}

function IssuedCouponRow({
  tx,
  now,
  claimedMinor,
  stallPubkey,
  tags = false,
}: {
  tx: WalletTransaction
  now: number
  /** Sum of the claims against this voucher, see `claimedByRow`. */
  claimedMinor: number
  stallPubkey?: string
  /** Kind and payment tags, on the Vouchers list where the filters name them. */
  tags?: boolean
}) {
  const paidBy = tags ? paidByOf(tx) : undefined
  // Expiry is the one thing a merchant gets asked about after the sale ("how
  // long do I have?"), so it leads the second line rather than hiding in detail.
  // `now` is the load time, not a fresh clock read — see useMerchantTransactions.
  const expired = tx.expiresAt !== undefined && tx.expiresAt <= now
  const claimLabel = cashbackClaimLabel(tx)
  const percent = claimedPercent(claimedMinor, tx.amount)
  const pie = pieExpiry(tx.expiresAt, now)
  // A card sale's processor reference, compact and copyable (#267). The copy
  // button sits OUTSIDE the row's link: a button nested in an anchor is
  // invalid HTML and a tap on it would also navigate.
  const cardRef = tx.type === 'cashback' ? undefined : cardReferenceOf(tx.issuanceWarrant)
  const cardPayment = useStallCardPaymentState(stallPubkey, { ref: cardRef, voucherId: tx.voucherId })
  const money = (minor: number) => formatFace(minor, { unit: tx.unit, decimals: tx.decimals })

  const link = (
    <Link
      // The VOUCHER, not the transaction that issued it. The row is a coupon
      // and the question behind it is "what happened to this coupon" — how
      // much came back, what stands behind it — which is a voucher question.
      // The issuing transaction is still one tap further in, in the record's
      // own details, for the reader who wants the movement rather than the
      // coupon.
      to={`/merchant/coupon/${encodeURIComponent(tx.voucherId ?? '')}`}
      className={`flex items-center gap-3 p-4 press-row${tags ? ' swap-in' : ''}`}
    >
      {/*
        How much has come back, in place of the clock this row used to carry.
        The clock flagged expiry; the wedge's colour now does (green, amber,
        red from `expiryState`, the badge's thresholds), the "Expires ..."
        words on the second line stay, and the accessible name says both, so
        colour is never the only signal.
      */}
      <span className="flex shrink-0">
        <ClaimedPie percent={percent} tone={pie.tone} label={`${percent}% claimed, ${pie.words}`} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-mono-900 dark:text-mono-50">
          {tx.memo || 'Voucher issued'}
        </p>
        {tags && (
          <TagList>
            <Tag>{voucherKindOf(tx) === 'cashlink' ? 'Cashlink' : 'Voucher'}</Tag>
            {paidBy && <PaidTag paidBy={paidBy} />}
          </TagList>
        )}
        <p className="truncate text-sm text-mono-500">
          {/*
            No status beyond expiry, deliberately. Whether the customer has spent
            it is not knowable from here — the coupon is bearer value in their
            wallet — and inventing "active" would be a claim this app cannot
            stand behind.
          */}
          {tx.expiresAt === undefined
            ? `Sold ${formatDate(tx.at)} · no expiry`
            : expired
              ? `Expired ${formatDate(tx.expiresAt)}`
              : `Expires ${formatDate(tx.expiresAt)}`}
          {/* No buyer here (C2B privacy): it stays on the row, never on screen. */}
          {/* A cashback's claim state comes from the portal, which does know it. */}
          {claimLabel ? ` · ${claimLabel}` : ''}
          {/* Which till sold it (#160 phase 6, F3), named from the roster, "(no longer in
              service)" once revoked. Absent on the owner's own sales. */}
          {tx.terminalPubkey && stallPubkey
            ? ` · Sold on ${handlerFor({ terminalPubkey: tx.terminalPubkey }, stallPubkey).label}`
            : ''}
        </p>
      </div>
      <p className="shrink-0 text-right text-mono-900 dark:text-mono-50">
        {formatFace(tx.amount, { unit: tx.unit, decimals: tx.decimals })}
      </p>
      <ChevronRight className="h-4 w-4 shrink-0 text-mono-400" />
    </Link>
  )

  if (!cardRef) return link
  return (
    <div>
      {link}
      <div className="-mt-3 flex items-center gap-1 px-4 pb-3 pl-11 text-xs text-mono-500">
        <span>Card</span>
        <CardReferenceMark reference={cardRef} />
        <CopyReferenceButton reference={cardRef} compact />
        <CardPaymentBadge state={cardPayment} money={money} className="ml-1" />
      </div>
    </div>
  )
}

/** Card or Counter, the same words on every merchant list. */
function PaidTag({ paidBy }: { paidBy: 'card' | 'counter' }) {
  return <Tag>{paidBy === 'card' ? 'Card' : 'Counter'}</Tag>
}
