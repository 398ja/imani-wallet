/**
 * The dispute evidence pack for one of the stall's own card sales (payment-adapter#353), through
 * merchant-service: `GET /api/v1/merchant/stripe/payments/{pi}/dispute-evidence` and
 * `POST .../dispute-evidence/prefill`. merchant-service reads the stall from the session, so a
 * stall can only ever read its own purchases (anything else is 404).
 *
 * Prefill only stages the text in Stripe (`submit=false`) and never overwrites what the stall
 * already typed there; the stall reviews and submits in its Stripe dashboard.
 */
export interface EvidenceSection {
  stripeField: string
  title: string
  text: string
}

export interface EvidencePack {
  paymentIntentId: string
  disputeId?: string
  reason?: string
  dueBy?: string
  overdue: boolean
  sections: EvidenceSection[]
  plainText: string
  gaps: string[]
}

export type PrefillOutcome =
  | { kind: 'staged'; filled: string[]; kept: string[] }
  | { kind: 'closed'; message: string }
  | { kind: 'failed'; message: string }

const PATH = '/api/v1/merchant/stripe/payments'

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

export function parseEvidencePack(raw: unknown): EvidencePack | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const paymentIntentId = str(r.payment_intent_id)
  const plainText = str(r.plain_text)
  if (!paymentIntentId || !plainText) return undefined
  const sections = Array.isArray(r.sections)
    ? r.sections.flatMap((s) => {
        if (!s || typeof s !== 'object') return []
        const x = s as Record<string, unknown>
        const title = str(x.title)
        const text = str(x.text)
        return title && text ? [{ stripeField: str(x.stripe_field) ?? '', title, text }] : []
      })
    : []
  return {
    paymentIntentId,
    ...(str(r.dispute_id) ? { disputeId: str(r.dispute_id) } : {}),
    ...(str(r.reason) ? { reason: str(r.reason) } : {}),
    ...(str(r.due_by) ? { dueBy: str(r.due_by) } : {}),
    overdue: r.overdue === true,
    sections,
    plainText,
    gaps: strings(r.gaps),
  }
}

function url(pi: string, suffix = ''): string {
  return `${PATH}/${encodeURIComponent(pi)}/dispute-evidence${suffix}`
}

/** The pack, or undefined when it cannot be read (not this stall's, not reachable). */
export async function fetchEvidencePack(pi: string): Promise<EvidencePack | undefined> {
  if (!/^pi_[A-Za-z0-9_]{1,250}$/.test(pi)) return undefined
  try {
    const response = await fetch(url(pi), {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return undefined
    return parseEvidencePack(await response.json())
  } catch {
    return undefined
  }
}

/** Stage the pack in Stripe without submitting it. */
export async function prefillEvidence(pi: string): Promise<PrefillOutcome> {
  try {
    const response = await fetch(url(pi, '/prefill'), {
      method: 'POST',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (response.ok) return { kind: 'staged', filled: strings(body.filled), kept: strings(body.kept) }
    const message = str(body.message) ?? str(body.reason) ?? `The service answered ${response.status}.`
    if (response.status === 409 && (body.code === 'DISPUTE_NOT_OPEN' || body.code === undefined)) {
      return { kind: 'closed', message }
    }
    return { kind: 'failed', message }
  } catch {
    return { kind: 'failed', message: 'Could not reach the service. Try again.' }
  }
}

export interface LocalRedemption {
  at: number
  amountWords: string
}

/**
 * The pack's text plus what only this wallet knows: when the voucher was spent at the stall. The
 * server cannot see redemptions of bearer vouchers, so the pack lists them as a gap; this fills it
 * from the stall's own records.
 */
export function evidenceText(pack: EvidencePack, redemptions: LocalRedemption[]): string {
  if (redemptions.length === 0) return pack.plainText
  const lines = [...redemptions]
    .sort((a, b) => a.at - b.at)
    .map((r) => `- ${new Date(r.at).toISOString()}: ${r.amountWords} redeemed at the stall`)
  return `${pack.plainText.trimEnd()}\n\nREDEMPTIONS RECORDED BY THE STALL'S WALLET\n${lines.join('\n')}\n`
}

/** Save the text as a file. */
export function downloadEvidence(pack: EvidencePack, text: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  a.download = `dispute-evidence-${pack.paymentIntentId}.txt`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(href), 0)
}

/** Open the browser's print dialog on the text, from which "Save as PDF" makes a PDF. */
export function printEvidence(pack: EvidencePack, text: string): boolean {
  const w = window.open('', '_blank')
  if (!w) return false
  const doc = w.document
  doc.title = `Dispute evidence ${pack.paymentIntentId}`
  const pre = doc.createElement('pre')
  pre.style.whiteSpace = 'pre-wrap'
  pre.style.font = '12px/1.5 ui-monospace, monospace'
  pre.textContent = text
  doc.body.appendChild(pre)
  w.focus()
  w.print()
  return true
}
