/**
 * The stall's deadline to answer an open card dispute (payment-adapter#353).
 *
 * payment-adapter's stall purchase state carries `dispute_due_by` and `dispute_reason` only while a
 * dispute is open, so a deadline here always means "evidence can still be sent". The alert is
 * in-app: it shows on the dashboard and the voucher record for every open dispute, and turns
 * urgent {@link REMINDER_DAYS} days before the deadline (the reminder the owner chose).
 *
 * Nothing here is legal advice; the words only say what Stripe's deadline is.
 */
import type { CardPaymentState } from './cardPaymentState'

/** The reminder: inside this many days the alert is urgent. */
export const REMINDER_DAYS = 3
const DAY_MS = 24 * 60 * 60 * 1000

export interface DisputeDeadline {
  ref?: string
  voucherId?: string
  reason?: string
  dueBy: string
  /** Whole days left, rounded down; 0 on the last day. Negative when overdue. */
  daysLeft: number
  urgent: boolean
  overdue: boolean
}

export function disputeDeadline(state: CardPaymentState | undefined, now: number): DisputeDeadline | undefined {
  if (!state?.disputeDueBy) return undefined
  const due = Date.parse(state.disputeDueBy)
  if (Number.isNaN(due)) return undefined
  const left = due - now
  const overdue = left <= 0
  const daysLeft = overdue ? -Math.ceil(-left / DAY_MS) : Math.floor(left / DAY_MS)
  return {
    ...(state.ref ? { ref: state.ref } : {}),
    ...(state.voucherId ? { voucherId: state.voucherId } : {}),
    ...(state.disputeReason ? { reason: state.disputeReason } : {}),
    dueBy: state.disputeDueBy,
    daysLeft,
    urgent: !overdue && left <= REMINDER_DAYS * DAY_MS,
    overdue,
  }
}

/** Every open dispute's deadline, soonest first. */
export function openDisputeDeadlines(states: CardPaymentState[] | undefined, now: number): DisputeDeadline[] {
  return (states ?? [])
    .map((s) => disputeDeadline(s, now))
    .filter((d): d is DisputeDeadline => d !== undefined)
    .sort((a, b) => Date.parse(a.dueBy) - Date.parse(b.dueBy))
}

const REASONS: Record<string, string> = {
  fraudulent: 'the cardholder says they did not make this payment',
  product_not_received: 'the cardholder says they did not receive what they paid for',
  product_unacceptable: 'the cardholder says what they received was not as described',
  duplicate: 'the cardholder says they were charged twice',
  subscription_canceled: 'the cardholder says they cancelled',
  credit_not_processed: 'the cardholder says a refund was promised but not made',
  unrecognized: 'the cardholder does not recognise the payment',
  general: 'the bank did not give a specific reason',
}

/** Stripe's reason code in plain words. Unknown codes are shown as they are. */
export function disputeReasonWords(reason: string | undefined): string {
  if (!reason) return 'the bank did not say why'
  return REASONS[reason] ?? reason.replace(/_/g, ' ')
}

/** "3 days left", "Last day", "Overdue". */
export function deadlineWords(d: DisputeDeadline): string {
  if (d.overdue) return 'Deadline passed'
  if (d.daysLeft === 0) return 'Last day to respond'
  return `${d.daysLeft} ${d.daysLeft === 1 ? 'day' : 'days'} left to respond`
}
