import { useCallback, useEffect, useState } from 'react'
import { Check, ChevronDown, Copy, RefreshCw, ShieldCheck, ShieldAlert } from 'lucide-react'

import { Screen, BackLink, PageHeader, Panel, Button } from '../components/ui'
import { ATTESTATION_KIND } from '../lib/attestationKind'
import { ledgerPubkey, reconcileAttestations } from '../lib/attestation'
import { findDuplicates, readAttestations, summarise, type LedgerSummary } from '../lib/audit'
import { allEvents } from '../lib/relay'
import { listTransactions, onWalletChanged, recordAttestationReceipt } from '../lib/wallet'
import { checkCashlinks, lastCashlinkCheck } from '../lib/cashbackVouchers'
import { IssuanceReconciliation, type CashlinkCheck } from '../components/IssuanceReconciliation'
import { toTransaction, type WalletTransaction } from '../lib/transactions'

/**
 * The merchant's public redemption ledger: their ledger ID, and the sweep that
 * makes a missing attestation mean something.
 *
 * Two review findings live here, and they are the same finding twice.
 *
 * 1. **The ledger ID was underivable.** The design says an auditor can fetch
 *    one merchant's whole set with `{authors:[ledgerPub]}` — but `ledgerSk` is
 *    `H(tag | merchantSk)`, derivable ONLY inside this wallet. Nothing exported
 *    it, so the headline capability was not deliverable for any merchant an
 *    auditor could name. This screen is that disclosure point.
 *
 * 2. **Absence did not yet mean anything.** A gap between local redemptions and
 *    published attestations had innocent explanations (tab closed mid-publish,
 *    relay dropped it). Until the merchant can see and close those gaps, a
 *    reader treating a gap as deliberate omission would be accusing honest
 *    stalls. The sweep is the gate; it belongs where the merchant can run it.
 *
 * Deliberately merchant-facing and manual. No customer-facing "this stall has
 * no record of your coupon" check ships until sweeps are routine — see
 * `docs/research/redemption-attestation-privacy.md`, which orders the work
 * producer -> sweep -> reader.
 *
 * ## Why the merchant sees the AUDITOR's view, not a friendlier one
 *
 * "Your published record" reads the stream back off the relay through
 * `src/lib/audit.ts` — the same reader the hosted audit API runs, and the same
 * one an external auditor would use. Nothing here reads local rows for that
 * panel, which is the whole point: a merchant is shown what everyone else can
 * see about them, so the reassurance means something. A screen that ran a
 * gentler check would be reassurance about nothing.
 *
 * No amounts appear, and there is nowhere to put one. The commitments are what
 * keep a stall's takings private, and the merchant can already read their own
 * figures in their transaction list.
 *
 * The customer's half of DEV-245 is NOT here, and cannot be built in the wallet
 * today: the nullifier hashes the token the merchant RECEIVED, and
 * `AtomicSendResponse` states that the send token "is NEVER returned during the
 * saga — it stays server-side". The customer holds `keep_token` (their change)
 * and never the bytes that were redeemed, so their wallet cannot compute the
 * nullifier to look up. That needs the gateway to return the nullifier on
 * COMPLETED, and it has its own card.
 */
export function LedgerPage({ stallPubkey }: { stallPubkey: string }) {
  const [issuanceRows, setIssuanceRows] = useState<WalletTransaction[]>([])
  /** When `issuanceRows` was read, for whether a Cashlink's claim window has closed. */
  const [loadedAt, setLoadedAt] = useState(0)
  /** The Cashlink status check this opening runs, and when the last complete one was. */
  const [cashlinkCheck, setCashlinkCheck] = useState<CashlinkCheck>(() => ({
    state: 'checking',
    lastCheckedAt: lastCashlinkCheck(stallPubkey),
  }))
  const [pubkey, setPubkey] = useState('')
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{
    checked: number
    missing: number
    republished: number
  } | null>(null)

  /**
   * What the merchant's OWN stream looks like when read back by the same reader
   * an external auditor uses.
   *
   * The point is that it is the same code. A merchant should be able to see
   * exactly what an auditor sees about them — if this screen ran a friendlier
   * check than `src/lib/audit.ts`, the reassurance it gave would be worthless.
   *
   * Scoped to this merchant's ledger key, so it reads one stall's records and
   * nobody else's.
   */
  const [ledger, setLedger] = useState<LedgerSummary | null>(null)
  /**
   * Distinct redemptions (nullifiers) in the stream. `ledger.redemptions` counts
   * EVENTS, and every "Check now" that republishes adds a byte-identical copy, so
   * the event count drifts above the number of redemptions a merchant made. The
   * same split as the audit API's `redemptions` vs `tokens` (#705).
   */
  const [distinct, setDistinct] = useState(0)
  const [conflicts, setConflicts] = useState(0)
  const [refused, setRefused] = useState(0)
  const [reading, setReading] = useState(false)
  /** The sweep threw. Distinct from "ran and found nothing", which is a result. */
  const [sweepFailed, setSweepFailed] = useState(false)

  const audit = useCallback(async () => {
    setReading(true)
    try {
      const key = ledgerPubkey()
      const events = await allEvents(key, ATTESTATION_KIND)
      const { accepted, rejected } = readAttestations(events)
      setLedger(summarise(accepted, key))
      setDistinct(new Set(accepted.filter((a) => a.ledgerPubkey === key).map((a) => a.nullifier)).size)
      // Conflicting only. A byte-identical republication is the sweep working
      // as designed, and showing it as a problem would make a merchant think
      // the button they just pressed broke something.
      setConflicts(findDuplicates(accepted).filter((d) => !d.benign).length)
      setRefused(rejected.length)
    } catch (error) {
      // Never throws to the screen: this is a read of a public stream, and a
      // relay that will not answer is not a fault of the merchant's books.
      console.error('[ledger] could not read the published stream', error)
    } finally {
      setReading(false)
    }
  }, [])

  useEffect(() => {
    // Independent of `audit()` above: that one reaches relays and can fail for
    // network reasons, while this is purely local and must still render when
    // the relay is unreachable.
    //
    // Re-read on every wallet change, because the Cashlink status refresh
    // below writes its results back as wallet changes: that is how a claim
    // moves from "waiting" to "Issued" while the screen is open.
    let refreshed = false
    // Another stall's check says nothing about this one's links.
    setCashlinkCheck({ state: 'checking', lastCheckedAt: lastCashlinkCheck(stallPubkey) })
    const load = () =>
      listTransactions()
        .then((rows) => {
          const loaded = rows.map(toTransaction)
          setIssuanceRows(loaded)
          setLoadedAt(Date.now())
          // Once per opening: each status written back fires the change event
          // that brings us here again.
          if (!refreshed) {
            refreshed = true
            void checkCashlinks(stallPubkey, loaded)
              .then(({ complete, lastCheckedAt }) => {
                setCashlinkCheck({ state: complete ? 'done' : 'failed', lastCheckedAt })
                setLoadedAt(Date.now())
              })
              .catch(() => setCashlinkCheck((prev) => ({ ...prev, state: 'failed' })))
          }
        })
        .catch((error) => {
          console.warn('[ledger] could not read issuance history', error)
        })
    void load()
    return onWalletChanged(() => void load())
  }, [stallPubkey])

  useEffect(() => {
    try {
      setPubkey(ledgerPubkey())
      void audit()
    } catch {
      // Locked wallet or no signer. Show the explanation rather than a blank
      // panel that looks like the feature is broken.
      setFailed(true)
    }
  }, [audit])

  const copy = useCallback(async () => {
    await navigator.clipboard.writeText(pubkey)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [pubkey])

  const sweep = useCallback(async () => {
    setBusy(true)
    setSweepFailed(false)
    try {
      // The sweep stamps a receipt onto every row it can (DEV-246): the gaps it
      // republishes, and the rows whose attestation was already published but
      // which carry no receipt — every redemption from before that feature.
      setResult(await reconcileAttestations(await listTransactions(), recordAttestationReceipt))
      // Re-read afterwards, so what the merchant sees is the ledger AS IT NOW
      // STANDS rather than the state that prompted the sweep. Reading first
      // would show the gaps it had just closed.
      await audit()
    } catch (error) {
      // Say something. Without this the promise rejected, the button re-enabled
      // itself, and the screen rendered NOTHING — a merchant taps "Check now"
      // and gets silence, which reads as a dead button rather than as a
      // failure they could act on.
      //
      // Found by driving the real screen in a real browser: the sweep reaches
      // IndexedDB through `listTransactions`, which throws "Wallet not opened
      // yet" whenever the store is not open. The jsdom tests mocked
      // `listTransactions`, so the whole failure path was invisible to them.
      console.error('[ledger] sweep failed', error)
      setResult(null)
      setSweepFailed(true)
    } finally {
      // Always clears: a relay timeout must not strand the button disabled
      // with no way back except a reload.
      setBusy(false)
    }
  }, [audit])

  if (failed) {
    return (
      <Screen>
        <BackLink to="/settings" label="Settings" />
        <PageHeader title="Redemption ledger" />
        {/* A neutral panel, not `Alert`: Alert renders red error styling, and a
            locked wallet is a normal state the merchant can resolve in one tap,
            not something that has gone wrong. */}
        <Panel className="p-5">
          <p className="text-sm text-mono-500">Unlock your wallet to see your ledger ID.</p>
        </Panel>
      </Screen>
    )
  }

  return (
    <Screen>
      <BackLink to="/settings" label="Settings" />
      <PageHeader
        title="Redemption ledger"
        subtitle="Proof you honoured the coupons you accepted"
      />

      <Panel className="p-5">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-mono-400" />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-mono-900 dark:text-mono-50">Your ledger ID</p>
            <p className="mt-1 text-sm text-mono-500">
              Share this with an auditor or a coupon issuer so they can check your record. It is
              not your account key, and it does not reveal what you redeemed or for how much.
            </p>
            {/* Copy is the intended path, so it comes first (#324). The raw
                characters stay folded under a deliberate step below it: the
                merchant does have to act on this value (an auditor needs it),
                but nobody needs to read 64 characters by default.

                Wrapped, not truncated, once shown: it exists to be COPIED, so
                it has to be shown in full and made selectable. `break-all`
                because a 64-char hash otherwise breaks mid-run, and
                `select-all` so a tap takes the whole value. Same chevron and
                curve as the record screens' disclosure (`records.tsx`). */}
            <Button variant="secondary" className="mt-3" onClick={copy}>
              {copied ? (
                <>
                  <Check className="mr-2 h-4 w-4" aria-hidden />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="mr-2 h-4 w-4" aria-hidden />
                  Copy ledger ID
                </>
              )}
            </Button>
            <details className="group mt-2">
              <summary className="pressable flex min-h-11 cursor-pointer list-none items-center gap-1 text-sm text-mono-500 [&::-webkit-details-marker]:hidden">
                Show ledger ID
                <ChevronDown
                  aria-hidden
                  className="h-4 w-4 shrink-0 text-mono-400 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] group-open:rotate-180 motion-reduce:transition-none"
                />
              </summary>
              <p className="break-all font-mono text-xs leading-relaxed text-mono-600 dark:text-mono-300 select-all">
                {pubkey}
              </p>
            </details>
          </div>
        </div>
      </Panel>

      <Panel className="mt-4 p-5">
        <div className="flex items-start gap-3">
          {conflicts > 0 ? (
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-500" aria-hidden />
          ) : (
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-mono-400" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <p className="font-medium text-mono-900 dark:text-mono-50">Your published record</p>
            <p className="mt-1 text-sm text-mono-500">
              Read back from the network the same way an auditor reads it, not from this device.
            </p>

            {reading && !ledger ? (
              <p className="mt-3 text-sm text-mono-500">Reading…</p>
            ) : ledger ? (
              <dl className="mt-3 space-y-1 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-mono-500">Redemptions published</dt>
                  <dd className="font-medium text-mono-900 dark:text-mono-50">
                    {distinct}
                  </dd>
                </div>
                {ledger.units.length > 0 && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-mono-500">Currencies</dt>
                    <dd className="text-mono-900 dark:text-mono-50">{ledger.units.join(', ')}</dd>
                  </div>
                )}
                {ledger.lastAt && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-mono-500">Most recent</dt>
                    <dd className="text-mono-900 dark:text-mono-50">
                      {new Date(ledger.lastAt).toLocaleString()}
                    </dd>
                  </div>
                )}
                {/* Only ever rendered when non-zero. A permanent "Conflicts: 0"
                    row trains the eye to skip the line that matters. */}
                {conflicts > 0 && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-red-600 dark:text-red-400">Conflicting records</dt>
                    <dd className="font-medium text-red-600 dark:text-red-400">{conflicts}</dd>
                  </div>
                )}
                {refused > 0 && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-mono-500">Unreadable records</dt>
                    <dd className="text-mono-900 dark:text-mono-50">{refused}</dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className="mt-3 text-sm text-mono-500">
                Could not reach the network. Your records are unaffected: this screen only reads.
              </p>
            )}

            {conflicts > 0 && (
              <p className="mt-3 text-sm text-red-600 dark:text-red-400">
                The same coupon appears twice with different details. That should not happen;
                contact support with your ledger ID.
              </p>
            )}

            {/* No amounts, anywhere on this panel, and no way to add one: the
                commitments are what keep a stall's takings private, and a screen
                that opened them would defeat the scheme for the sake of a number
                the merchant can already read in their own transaction list. */}
          </div>
        </div>
      </Panel>

      <IssuanceReconciliation
        transactions={issuanceRows}
        stallPubkey={stallPubkey}
        now={loadedAt}
        cashlinkCheck={cashlinkCheck}
      />

      <Panel className="mt-4 p-5">
        <p className="font-medium text-mono-900 dark:text-mono-50">Check for gaps</p>
        <p className="mt-1 text-sm text-mono-500">
          Compares the redemptions on this device against what is published, and republishes
          anything missing. A record can go missing if the app closed or the network dropped
          mid-send.
        </p>
        <Button className="mt-3" onClick={sweep} disabled={busy}>
          {/* motion-reduce: a continuous rotation is the vestibular motion that
              setting asks us to drop, and the button's own label already says
              the sweep is running. */}
          <RefreshCw
            className={`mr-2 h-4 w-4 ${busy ? 'animate-spin motion-reduce:animate-none' : ''}`}
            aria-hidden
          />
          {busy ? 'Checking…' : 'Check now'}
        </Button>

        {sweepFailed && (
          <p className="mt-3 text-sm text-red-600 dark:text-red-400" role="status">
            Could not finish the check. Nothing was changed — try again in a moment.
          </p>
        )}

        {result && (
          <p className="mt-3 text-sm text-mono-600 dark:text-mono-300" role="status">
            {result.checked === 0
              ? 'No redemptions on this device to check yet.'
              : result.missing === 0
                ? `All ${result.checked} redemptions recorded on this device are published.` +
                  (ledger && distinct > result.checked
                    ? ` The other ${distinct - result.checked} published were taken on your other devices or tills.`
                    : '')
                : `Found ${result.missing} missing of the ${result.checked} recorded on this device. Republished ${result.republished}.`}
          </p>
        )}
      </Panel>
    </Screen>
  )
}
