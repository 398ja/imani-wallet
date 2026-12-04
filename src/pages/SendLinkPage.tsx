import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronRight, Link2 } from 'lucide-react'
import type { Voucher } from '@imani/voucher-send'
import type { VoucherRow } from '@imani/wallet-storage'

import { Alert, AmountEntry, BackLink, Button, Centered, Input, Notice, PageHeader, Panel, Screen } from '../components/ui'
import { SwipeToConfirm } from '../components/ui/SwipeToConfirm'
import { ClaimLinkPanel } from '../components/CashbackClaimLink'
import { formatFace, parseAmountToMinor, formatDate } from '../lib/format'
import { roundedOnceTotal, roundingShortfallNote, spendableTotal } from '../lib/couponTotals'
import {
  DEFAULT_EXPIRY_DAYS,
  EXPIRY_CHOICES_DAYS,
  GIFT_EXPIRES_SOON_COPY,
  GIFT_NOT_YET_COPY,
  OWN_STALL_COPY,
  expiryChoices,
  expiryLimitCopy,
  giftExclusion,
  giftExpiry,
  type GiftExclusion,
} from '../lib/giftLink'
import { cashlinkDirectOpen, linkLimitMessage, sendGift, settleAndCountLinks, warmCashlinkPath, type LinkCounts } from '../lib/giftLinks'
import { cashlinkDebit } from '../lib/cashlinkDebit'
import { debitNote } from '../lib/sendFace'
import { useMerchantLabel } from '../lib/identity'
import { toMerchants, type Merchant } from '../lib/merchants'
import { SendOutcomeUnknownError, splitObstacle, withoutInFlight } from '../lib/pay'
import { listVouchers } from '../lib/wallet'
import { toEpochMs } from '../lib/format'
import { userMessage } from '../lib/userMessage'
import { RETURN_PROMISE_COPY, RETURNS_ON_ITS_OWN_COPY, RETURNS_WHEN_OPENED_COPY } from '../lib/cashlinkCopy'

/**
 * Send by link (claim links phase 4, spec 4.2): "Anyone, by link".
 *
 * Pick a voucher (licences, terminal credentials, locked vouchers, the sender's own stall's coupons,
 * coupons that cannot be checked yet and coupons about to expire excluded), an amount and how long
 * the link lasts (Q3: 1, 7 or 30 days, default 7; #295 Q8: only the choices that end at least a day
 * before the coupon), confirm, and get a link and QR. At most ten links may wait at once (Q5), and
 * opening this screen first takes back any that have expired (#295 phase 0). The link is shown here
 * and in History, and never logged.
 */
type Option = {
  merchant: Merchant
  unit: string
  decimals: number
  /** The balance, rounded once per voucher as Home shows it (`roundedOnceTotal`). */
  total: number
  /** What can be drawn: a cent less when a voucher is held as several coupons (`spendableTotal`). */
  spendable: number
  vouchers: Voucher[]
}

/** Why some coupons are not offered, so the picker can say so in plain words. */
type Left = Partial<Record<GiftExclusion, boolean>>

function options(merchants: Merchant[], sender: string, nowMs: number): { usable: Option[]; ownStall: boolean; left: Left } {
  const byKey = new Map<string, Option>()
  const left: Left = {}
  for (const merchant of merchants) {
    for (const group of merchant.groups) {
      const vouchers = group.vouchers.filter((v) => {
        const why = giftExclusion(v.token, v.issuer_id ?? merchant.pubkey, sender, nowMs)
        if (why) left[why] = true
        return why === null
      })
      if (vouchers.length === 0) continue
      const key = `${merchant.pubkey}|${group.unit.toUpperCase()}`
      const found = byKey.get(key)
      if (found) {
        found.vouchers.push(...vouchers)
      } else {
        byKey.set(key, { merchant, unit: group.unit, decimals: group.decimals, total: 0, spendable: 0, vouchers })
      }
    }
  }
  // Rounded once per voucher, not per coupon (georges 8.98 vs 8.99): the giftable coupons only.
  for (const o of byKey.values()) {
    o.total = roundedOnceTotal(o.vouchers)
    o.spendable = spendableTotal(o.vouchers)
  }
  return { usable: [...byKey.values()].sort((a, b) => b.total - a.total), ownStall: !!left.own_stall, left }
}

/** The plain-words reasons for what the picker left out, own stall first (it says where to go). */
function leftOutCopy(left: Left): string[] {
  const out: string[] = []
  if (left.own_stall) out.push(OWN_STALL_COPY)
  if (left.not_yet) out.push(GIFT_NOT_YET_COPY)
  if (left.expires_soon) out.push(GIFT_EXPIRES_SOON_COPY)
  return out
}

export function SendLinkPage({ pubkey }: { pubkey: string }) {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  /**
   * The merchant already chosen on Send, when Send was opened from a merchant's page (owner report
   * 2026-10-14): asking "Which voucher?" again was confusing. Dropped by "Choose another voucher".
   */
  const [from, setFrom] = useState<string | null>(params.get('from'))
  const unit = params.get('unit')
  const back = params.get('from') ? `/send?from=${encodeURIComponent(params.get('from')!)}` : '/send'
  const [merchants, setMerchants] = useState<Merchant[] | null>(null)
  /** The rows the Cashlink is planned from, so the confirm screen's figure follows `sendGift`. */
  const [rows, setRows] = useState<VoucherRow[]>([])
  const [counts, setCounts] = useState<LinkCounts | null>(null)
  /** When the screen opened, ms: what "about to expire" is measured from on the picker. */
  const [openedAt] = useState(() => Date.now())
  const [picked, setPicked] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [memo, setMemo] = useState('')
  const [days, setDays] = useState<number>(DEFAULT_EXPIRY_DAYS)
  /** When Continue was tapped, ms: the expiry is fixed then, so the confirm screen and the send agree. */
  const [confirmedAt, setConfirmedAt] = useState<number | null>(null)
  const confirming = confirmedAt !== null
  const [status, setStatus] = useState<{ step: 'idle' | 'sending' } | { step: 'failed' | 'unconfirmed'; message: string }>({ step: 'idle' })
  const [sent, setSent] = useState<{ link: string; x: number; face: string; delivered: boolean; onItsOwn: boolean } | null>(null)

  useEffect(() => {
    listVouchers().then((all) => {
      setRows(all)
      setMerchants(toMerchants(withoutInFlight(all, pubkey)))
    })
    // #295 phase 0: take back expired links and mark claimed ones BEFORE counting, so links that
    // have expired never block a new one.
    void settleAndCountLinks().then(setCounts, () => setCounts({ waiting: 0, expiredUnreturned: 0 }))
    // #543: while the amount is typed, open the mint connection, read its keyset and load the
    // direct path's code, so "Make Cashlink" does not wait for any of it (as Use online does, #477).
    void warmCashlinkPath()
  }, [pubkey])

  if (merchants === null || counts === null) return <Centered>Checking your vouchers…</Centered>

  if (sent) {
    return (
      <Screen>
        <PageHeader title="Cashlink ready" subtitle={`${sent.face} · expires ${formatDate(sent.x * 1000)}`} />
        <Panel className="mb-4 p-5">
          <ClaimLinkPanel link={sent.link} expiresAt={sent.x * 1000} qrAlt="QR code to claim this Cashlink" />
        </Panel>
        {/* A delay, not a failure: the link exists and will work. Amber and a
            polite status rather than the red assertive `Alert`, which made a
            finished send read as a failed one. */}
        {!sent.delivered && (
          <Notice tone="warning">The Cashlink is made. Its voucher may take a moment to reach it, so it can be opened in a minute.</Notice>
        )}
        {/* mono-500, not mono-400: the lighter grey is about 2.5:1 on the page,
            too faint for the sentence that says where the link lives now. */}
        <p className="mb-4 text-sm text-mono-500 dark:text-mono-400">
          {sent.onItsOwn ? RETURNS_ON_ITS_OWN_COPY : RETURNS_WHEN_OPENED_COPY} You can show it again, or take it back, from your history.
        </p>
        <Button size="lg" className="w-full" onClick={() => navigate('/')}>
          Done
        </Button>
      </Screen>
    )
  }

  const limit = linkLimitMessage(counts)
  if (limit) {
    return (
      <Screen>
        <BackLink to={back} label="Back" />
        <PageHeader title="Send a Cashlink" />
        <Alert>{limit}</Alert>
      </Screen>
    )
  }

  const { usable: all, left } = options(merchants, pubkey, openedAt)
  if (from !== null) {
    const theirs = merchants.filter((m) => m.pubkey.toLowerCase() === from.toLowerCase())
    const mine = options(theirs, pubkey, openedAt)
    if (mine.usable.length === 0) {
      // Say why for THIS merchant, rather than the whole picker or "no vouchers" (which may be untrue).
      const held = theirs.some((m) => m.groups.some((g) => g.vouchers.length > 0))
      return (
        <Screen>
          <BackLink to={back} label="Back" />
          <PageHeader title="Send a Cashlink" />
          <Alert>
            {mine.ownStall
              ? OWN_STALL_COPY
              : mine.left.not_yet
                ? GIFT_NOT_YET_COPY
                : mine.left.expires_soon
                  ? GIFT_EXPIRES_SOON_COPY
                  : held
                    ? 'None of your vouchers from this merchant can be sent as a Cashlink.'
                    : 'You have no vouchers left from this merchant to send.'}
          </Alert>
          {all.length > 0 && (
            <Button variant="secondary" className="w-full" onClick={() => setFrom(null)}>
              Choose another voucher
            </Button>
          )}
        </Screen>
      )
    }
  }
  const narrowed = from === null ? all : all.filter((o) => o.merchant.pubkey.toLowerCase() === from.toLowerCase())
  const sameUnit = unit && from !== null ? narrowed.filter((o) => o.unit.toUpperCase() === unit.toUpperCase()) : []
  const usable = sameUnit.length > 0 ? sameUnit : narrowed
  if (usable.length === 0) {
    return (
      <Screen>
        <BackLink to={back} label="Back" />
        <PageHeader title="Send a Cashlink" />
        <Alert>{leftOutCopy(left)[0] ?? 'You have no vouchers to send.'}</Alert>
      </Screen>
    )
  }

  const chosen = usable.length === 1 ? usable[0] : usable.find((o) => key(o) === picked) ?? null

  if (chosen === null) {
    return (
      <Screen>
        <BackLink to={back} label="Back" />
        <PageHeader title="Which voucher?" subtitle="Send to anyone, as a Cashlink" />
        {leftOutCopy(left).map((line) => (
          <p key={line} className="mb-3 text-sm text-mono-500 dark:text-mono-400">
            {line}
          </p>
        ))}
        <div className="space-y-2">
          {usable.map((o) => (
            <button
              key={key(o)}
              type="button"
              onClick={() => setPicked(key(o))}
              className="pressable flex w-full items-center justify-between rounded-2xl bg-white p-4 text-left dark:bg-mono-900"
            >
              <div className="min-w-0">
                <MerchantText merchant={o.merchant} />
                <p className="text-sm text-mono-500">{formatFace(o.total, o)}</p>
              </div>
              <ChevronRight className="h-5 w-5 text-mono-400" aria-hidden />
            </button>
          ))}
        </div>
      </Screen>
    )
  }

  const minor = parseAmountToMinor(amount, chosen.decimals)
  const obstacle = minor === null || minor <= 0 ? null : splitObstacle(chosen.vouchers, minor)
  const short = minor !== null && minor > chosen.total
  const roundingNote =
    minor === null || minor <= 0 ? null : roundingShortfallNote(minor, chosen.spendable, chosen.total, (v) => formatFace(v, chosen))
  const expiries = chosen.vouchers.map((v) => toEpochMs(v.expires_at))
  // #295 Q8: only the choices that end at least a day before the voucher. The others stay on screen,
  // dimmed, with the reason underneath, so the three familiar choices never move about.
  const allowed = expiryChoices(openedAt, expiries)
  const soonest = expiries.reduce<number | undefined>((s, e) => (e === undefined ? s : s === undefined ? e : Math.min(s, e)), undefined)
  // A remembered choice that this voucher does not allow falls back to the longest it does.
  const effectiveDays = allowed.includes(days) ? days : allowed[allowed.length - 1] ?? days
  const x = giftExpiry(confirmedAt ?? 0, effectiveDays, expiries)

  if (confirming && minor !== null) {
    // #635: what really leaves. Exact on the locked path; on the ordinary send an NGN coupon sends
    // the fewest sats worth the request, up to a sat more, as Send and Pay already say.
    const debit = cashlinkDebit({
      rows,
      vouchers: chosen.vouchers,
      payer: pubkey,
      stall: chosen.merchant.pubkey,
      unit: chosen.unit,
      amount: minor,
      x,
      nowS: Math.floor((confirmedAt ?? openedAt) / 1000),
      direct: cashlinkDirectOpen(pubkey),
    })
    const overNote = debitNote(minor, debit, (v) => formatFace(v, chosen))
    const face = formatFace(overNote ? debit : minor, chosen)
    return (
      <Screen>
        <BackLink to="/" label="Cancel" />
        <PageHeader title="Confirm send" />
        <Panel className="mb-6 p-5">
          {/* #635: the headline is what really leaves; the asked amount, when it differs, under it. */}
          <p className="text-amount text-mono-900 dark:text-mono-50">{face}</p>
          {overNote && <p className="mt-1 text-xs text-mono-500">You asked to send {formatFace(minor, chosen)}.</p>}
          <p className="mt-3 text-sm text-mono-700 dark:text-mono-200">
            Anyone with the link can claim {face} from <MerchantText merchant={chosen.merchant} />. You can take it back until it is
            claimed.
          </p>
          <p className="mt-2 text-sm text-mono-500">
            The link expires on {formatDate(x * 1000)}. {RETURN_PROMISE_COPY}
          </p>
          {overNote && <p className="mt-3 text-xs text-mono-500">{overNote}</p>}
        </Panel>
        {/* Spec 5.4: a handle binds the voucher to its recipient, a link does not. */}
        <p className="mb-4 text-sm text-mono-500 dark:text-mono-400">
          If you know their handle, send to them directly: nobody else can claim it.
        </p>
        {(status.step === 'failed' || status.step === 'unconfirmed') && <Alert>{status.message}</Alert>}
        <div className="space-y-2">
          <SwipeToConfirm
            label="Make Cashlink"
            busy={status.step === 'sending'}
            busyLabel="Making the Cashlink…"
            prompt={status.step === 'unconfirmed' ? 'Still going through' : undefined}
            disabled={status.step === 'unconfirmed'}
            onConfirm={async () => {
              setStatus({ step: 'sending' })
              try {
                const out = await sendGift({
                  payer: pubkey,
                  merchant: chosen.merchant,
                  unit: chosen.unit,
                  amount: minor,
                  memo: memo.trim() || undefined,
                  x,
                })
                setSent({ link: out.link, x: out.x, face: formatFace(Math.max(out.result.sent ?? out.result.delivered, out.result.delivered), chosen) /* #635: what really left */, delivered: out.delivered, onItsOwn: out.returnsOnItsOwn === true })
              } catch (e) {
                setStatus({
                  step: e instanceof SendOutcomeUnknownError ? 'unconfirmed' : 'failed',
                  message: userMessage(e, 'Send failed.'),
                })
                // #651: the wallet keeps checking; the screen follows when the answer comes.
                if (e instanceof SendOutcomeUnknownError) {
                  void e.settled?.then((out) => {
                    if (!out) return
                    setStatus(
                      out instanceof Error
                        ? { step: 'failed', message: userMessage(out, 'Send failed.') }
                        : { step: 'unconfirmed', message: 'It went through. Your Cashlink is in your history.' },
                    )
                  })
                }
              }
            }}
          />
          <Button
            variant="ghost"
            className="w-full"
            disabled={status.step === 'sending' || status.step === 'unconfirmed'}
            onClick={() => {
              setConfirmedAt(null)
              setStatus({ step: 'idle' })
            }}
          >
            Back
          </Button>
        </div>
      </Screen>
    )
  }

  return (
    <Screen>
      <BackLink to={back} label="Back" />
      <PageHeader title="How much?" subtitle="Send to anyone, as a Cashlink" />
      <div className="space-y-4">
        <AmountEntry
          label={`Amount (${chosen.unit})`}
          currency={chosen.unit}
          decimals={chosen.decimals}
          value={amount}
          onChange={setAmount}
          max={chosen.total}
          autoFocus
          caption={
            <>
              {formatFace(chosen.total, chosen)} available from <MerchantText merchant={chosen.merchant} />
              {usable.length > 1 && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className="pressable -my-3 inline-block py-3 underline"
                    onClick={() => { setPicked(null); setAmount('') }}
                  >
                    change
                  </button>
                </>
              )}
            </>
          }
        />
        <div>
          <p className="mb-2 text-sm font-medium text-mono-700 dark:text-mono-200">Link expires in</p>
          <div className="flex gap-2" role="radiogroup" aria-label="Link expires in">
            {EXPIRY_CHOICES_DAYS.map((d) => {
              const ok = allowed.includes(d)
              return (
                <Button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={effectiveDays === d}
                  aria-disabled={!ok || undefined}
                  disabled={!ok}
                  variant={effectiveDays === d ? 'primary' : 'secondary'}
                  size="sm"
                  className={ok ? undefined : 'opacity-40'}
                  onClick={() => setDays(d)}
                >
                  {d === 1 ? '1 day' : `${d} days`}
                </Button>
              )
            })}
          </div>
          {allowed.length < EXPIRY_CHOICES_DAYS.length && soonest !== undefined && (
            <p className="mt-2 text-sm text-mono-500 dark:text-mono-400">{expiryLimitCopy(soonest, formatDate)}</p>
          )}
        </div>
        <Input label="Note (optional)" placeholder="Happy birthday" value={memo} onChange={(e) => setMemo(e.target.value)} />
        {short && <Alert>Short by {formatFace(minor - chosen.total, chosen)}.</Alert>}
        {!short && roundingNote && <Alert>{roundingNote}</Alert>}
        {!short && !roundingNote && obstacle && <Alert>{obstacle}</Alert>}
        <Button
          size="lg"
          className="w-full"
          disabled={minor === null || minor <= 0 || short || !!roundingNote || !!obstacle}
          onClick={() => {
            setDays(effectiveDays)
            setConfirmedAt(Date.now())
          }}
        >
          Continue
        </Button>
      </div>
    </Screen>
  )
}

/** The entry on Send's first step (spec 4.2 step 1). */
export function SendByLinkOption({ from, unit }: { from?: string | null; unit?: string | null } = {}) {
  const navigate = useNavigate()
  // Carries the merchant (and unit) Send already knows, so the link flow does not ask again.
  const query = from ? `?from=${encodeURIComponent(from)}${unit ? `&unit=${encodeURIComponent(unit)}` : ''}` : ''
  return (
    <button
      type="button"
      onClick={() => navigate(`/send/link${query}`)}
      className="pressable mt-4 flex w-full items-center gap-3 rounded-2xl bg-white p-4 text-left dark:bg-mono-900"
    >
      <Link2 className="h-5 w-5 text-mono-500" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-mono-900 dark:text-mono-50">Anyone, as a Cashlink</p>
        <p className="text-sm text-mono-500">Make a link or QR anyone can claim</p>
      </div>
      <ChevronRight className="h-5 w-5 text-mono-400" aria-hidden />
    </button>
  )
}

function MerchantText({ merchant }: { merchant: Merchant }) {
  return <>{useMerchantLabel(merchant)}</>
}

function key(o: Option): string {
  return `${o.merchant.pubkey}|${o.unit.toUpperCase()}`
}
