import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ShieldAlert } from 'lucide-react'

import { useStallDisputeDeadlines } from '../hooks/useStallDisputeDeadlines'
import type { CardPaymentState } from '../lib/cardPaymentState'
import {
  deadlineWords,
  disputeDeadline,
  disputeReasonWords,
} from '../lib/disputeDeadline'
import {
  downloadEvidence,
  evidenceText,
  fetchEvidencePack,
  prefillEvidence,
  printEvidence,
  type EvidencePack,
  type LocalRedemption,
} from '../lib/disputeEvidence'
import { formatDate } from '../lib/format'

const CALM =
  'bg-amber-50 text-amber-900 ring-amber-300 dark:bg-amber-950/50 dark:text-amber-200 dark:ring-amber-800'
const URGENT = 'bg-red-50 text-red-900 ring-red-300 dark:bg-red-950/50 dark:text-red-200 dark:ring-red-800'

/**
 * The dashboard's in-app alert (payment-adapter#353): one line per open card dispute, linking to
 * the voucher where the evidence is prepared. Urgent within the 3-day reminder. Renders nothing
 * when there are none.
 */
export function DisputeDeadlineAlert({ stallPubkey }: { stallPubkey: string }) {
  const deadlines = useStallDisputeDeadlines(stallPubkey)
  if (deadlines.length === 0) return null
  const urgent = deadlines.some((d) => d.urgent || d.overdue)
  return (
    <div
      role="alert"
      data-testid="dispute-deadline-alert"
      data-urgent={urgent}
      className={`mb-6 flex flex-col gap-2 rounded-2xl p-4 text-[15px] leading-snug ring-1 ring-inset ${urgent ? URGENT : CALM}`}
    >
      <p className="flex items-center gap-2 font-medium">
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        {deadlines.length === 1 ? 'A card payment is disputed' : `${deadlines.length} card payments are disputed`}
      </p>
      <ul className="flex flex-col gap-1">
        {deadlines.map((d) => (
          <li key={d.ref ?? d.dueBy}>
            {d.voucherId ? (
              <Link className="underline" to={`/merchant/coupon/${encodeURIComponent(d.voucherId)}`}>
                {deadlineWords(d)} · by {formatDate(d.dueBy)}
              </Link>
            ) : (
              <span>
                {deadlineWords(d)} · by {formatDate(d.dueBy)}
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="text-sm">Open the voucher to prepare your evidence. Stripe decides the dispute, not Imani.</p>
    </div>
  )
}

type Busy = 'idle' | 'loading' | 'staging'

/**
 * On the voucher record: the deadline, why the bank says the payment is disputed, and the
 * evidence pack to download, print as PDF or stage in Stripe. Only while a dispute is open.
 */
export function DisputeEvidencePanel({
  state,
  redemptions,
}: {
  state: CardPaymentState | undefined
  redemptions: LocalRedemption[]
}) {
  const [now] = useState(() => Date.now())
  const [pack, setPack] = useState<EvidencePack | null>()
  const [busy, setBusy] = useState<Busy>('idle')
  const [note, setNote] = useState<string>()
  const deadline = disputeDeadline(state, now)
  if (!deadline || !state?.ref) return null
  const ref = state.ref

  const withPack = async (act: (p: EvidencePack) => void) => {
    let p = pack
    if (!p) {
      setBusy('loading')
      p = (await fetchEvidencePack(ref)) ?? null
      setPack(p)
      setBusy('idle')
    }
    if (p) act(p)
    else setNote('The evidence pack could not be loaded. Try again in a moment.')
  }

  const stage = async () => {
    setBusy('staging')
    const out = await prefillEvidence(ref, redemptions)
    setBusy('idle')
    if (out.kind === 'staged') {
      setNote(
        out.filled.length > 0
          ? `Added to your Stripe dispute (${out.filled.length} ${out.filled.length === 1 ? 'field' : 'fields'}), not yet submitted. Review and submit it in Stripe.`
          : 'Your Stripe dispute already had text in every field, so nothing was changed.',
      )
    } else setNote(out.message)
  }

  const tone = deadline.urgent || deadline.overdue ? URGENT : CALM
  return (
    <section
      data-testid="dispute-evidence-panel"
      aria-label="Card dispute"
      className={`mb-6 flex flex-col gap-3 rounded-2xl p-4 text-[15px] leading-snug ring-1 ring-inset ${tone}`}
    >
      <p className="font-medium">
        {deadlineWords(deadline)} · by {formatDate(deadline.dueBy)}
      </p>
      <p>The bank opened a dispute because {disputeReasonWords(deadline.reason)}.</p>
      {!deadline.overdue ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="rounded-full bg-white/70 px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-current dark:bg-black/20"
            disabled={busy !== 'idle'}
            onClick={() => void withPack((p) => downloadEvidence(p, evidenceText(p, redemptions)))}
          >
            Download evidence
          </button>
          <button
            type="button"
            className="rounded-full bg-white/70 px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-current dark:bg-black/20"
            disabled={busy !== 'idle'}
            onClick={() =>
              void withPack((p) => {
                if (!printEvidence(p, evidenceText(p, redemptions))) setNote('Allow pop-ups to print or save as PDF.')
              })
            }
          >
            Print or save as PDF
          </button>
          <button
            type="button"
            className="rounded-full bg-white/70 px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-current dark:bg-black/20"
            disabled={busy !== 'idle'}
            onClick={() => void stage()}
          >
            {busy === 'staging' ? 'Adding…' : 'Add to my Stripe dispute'}
          </button>
        </div>
      ) : (
        <p className="text-sm">Stripe no longer accepts evidence for this dispute.</p>
      )}
      {pack && pack.gaps.length > 0 ? (
        <div className="text-sm">
          <p className="font-medium">Not in the pack, add it yourself if you have it:</p>
          <ul className="list-disc pl-5">
            {pack.gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {note ? (
        <p role="status" className="text-sm">
          {note}
        </p>
      ) : null}
    </section>
  )
}
