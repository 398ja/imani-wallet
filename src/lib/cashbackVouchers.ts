/**
 * The claim state of cashback vouchers on the merchant's Vouchers list (#144).
 *
 * A cashback code is redeemed on a phone this device never sees, so only the
 * portal knows whether it was claimed. This asks it, within bounds: only rows
 * that can still change, and only when the list opens. A list with fifty
 * settled cashbacks costs no requests at all.
 */
import {
  fetchCashbackStatus,
  isTerminalCashbackStatus,
  type CashbackStatusReading,
} from './cashback'
import type { WalletTransaction } from './transactions'
import { recordCashbackStatus } from './wallet'

/**
 * How many status requests may be in flight at once. A merchant with many
 * open cashbacks should not burst the portal every time the list opens.
 */
export const STATUS_REFRESH_CONCURRENCY = 3

/** How long one status request may take before this pass gives up on it. */
const STATUS_REFRESH_TIMEOUT_MS = 8_000

/** The effects and clock, passed in so the bounds can be tested without a network. */
export interface ClaimRefreshPorts {
  fetchStatus: (cashbackId: string) => Promise<CashbackStatusReading | null>
  /** False when the status could not be saved: the answer then counts as not heard. */
  recordStatus: (rowId: string, reading: CashbackStatusReading) => Promise<boolean | void>
  now?: number
  timeoutMs?: number
}

const livePorts: ClaimRefreshPorts = {
  fetchStatus: fetchCashbackStatus,
  recordStatus: recordCashbackStatus,
}

/**
 * A Cashlink whose final status this device does not know yet.
 *
 * Asked even past its claim window. The window closing does not settle it: a customer may have
 * claimed it inside the window while this device was offline, or another device took the claim
 * notice. Until the portal says Claimed, Expired, Revoked or ManualAttention, this device cannot
 * tell a missed claim from an expiry, and the first is money still owed. The portal keeps the
 * record and its status after the window (gateway-portal docs/cashback.md), so each such row is
 * asked until it settles, and then never again.
 */
function needsRefresh(row: WalletTransaction): boolean {
  return (
    row.type === 'cashback' &&
    Boolean(row.cashbackId) &&
    Boolean(row.voucherId) &&
    !isTerminalCashbackStatus(row.cashbackStatus)
  )
}

/** The reading, or null if it takes longer than `ms`. Null is "could not check". */
function withTimeout<T>(work: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const giveUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([work, giveUp]).finally(() => clearTimeout(timer))
}

/**
 * Ask the portal about every open cashback voucher once, and write back the
 * ones that have settled.
 *
 * Only terminal answers are written, matching `useCashbackStatus`: an
 * `Unclaimed` reading is stale as it lands, and storing it would make a row
 * look checked when nothing durable was learned. The write fires the wallet's
 * change event, which reloads the list with the new label.
 */
export async function refreshCashbackClaims(
  rows: readonly WalletTransaction[],
  ports: ClaimRefreshPorts = livePorts,
): Promise<ClaimRefreshResult> {
  const timeoutMs = ports.timeoutMs ?? STATUS_REFRESH_TIMEOUT_MS
  const queue = rows.filter((row) => needsRefresh(row))
  const asked = queue.length
  let answered = 0

  // A few workers draining one queue: at most STATUS_REFRESH_CONCURRENCY
  // requests in flight, and a slow one holds up only its own worker.
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const reading = await withTimeout(ports.fetchStatus(row.cashbackId as string), timeoutMs)
      if (!reading) continue
      // A final answer counts only once it is saved: one that was lost leaves the row as it was,
      // and dating the check would show stale figures as fresh.
      if (isTerminalCashbackStatus(reading.status)) {
        if ((await ports.recordStatus(row.id, reading)) === false) continue
      }
      answered += 1
    }
  }
  await Promise.all(Array.from({ length: STATUS_REFRESH_CONCURRENCY }, worker))
  return { asked, answered }
}

/**
 * How many open Cashlinks a pass asked about, and how many the portal answered. An `Unclaimed`
 * answer counts: it is not written to the row, but it is still news that nothing has changed.
 */
export interface ClaimRefreshResult {
  asked: number
  answered: number
}

/**
 * When this device last heard back about every open Cashlink of a stall, per stall.
 *
 * Needed because only final statuses are written to the rows: a link still `Unclaimed` looks the
 * same whether it was checked a minute ago or never, and a merchant reading "waiting to be
 * claimed" needs to know how fresh that is. Device-local and cleared at logout with the other
 * `imani-wallet:` keys; a missing record only means "not checked yet here".
 */
export const CASHLINK_CHECKED_PREFIX = 'imani-wallet:cashlink-checked:'

export function lastCashlinkCheck(stallPubkey: string): number | undefined {
  try {
    const at = Number(localStorage.getItem(CASHLINK_CHECKED_PREFIX + stallPubkey))
    return Number.isFinite(at) && at > 0 ? at : undefined
  } catch {
    return undefined
  }
}

function recordCashlinkCheck(stallPubkey: string, at: number): void {
  try {
    localStorage.setItem(CASHLINK_CHECKED_PREFIX + stallPubkey, String(at))
  } catch {
    // Storage full or unavailable: the screen says "not checked yet", which is the safe side.
  }
}

/**
 * `refreshCashbackClaims`, remembering when it last got a complete answer.
 *
 * Recorded only when the portal answered for EVERY open link. A pass that reached half of them
 * would otherwise date the other half as freshly checked. A pass with nothing to ask is complete:
 * every link has settled, so there is nothing a check could change.
 */
export async function checkCashlinks(
  stallPubkey: string,
  rows: readonly WalletTransaction[],
  ports: ClaimRefreshPorts = livePorts,
): Promise<{ complete: boolean; lastCheckedAt: number | undefined }> {
  const result = await refreshCashbackClaims(rows, ports)
  const complete = result.answered === result.asked
  if (complete) recordCashlinkCheck(stallPubkey, ports.now ?? Date.now())
  return { complete, lastCheckedAt: lastCashlinkCheck(stallPubkey) }
}

/**
 * What each portal status means to a merchant. The portal's enum is not shown
 * as is: "ManualAttention" and "Revoked" are not words a stall uses.
 */
const CLAIM_LABELS: Record<string, string> = {
  Unclaimed: 'Not claimed yet',
  Claimed: 'Claimed',
  Revoked: 'Withdrawn',
  Expired: 'Expired',
  ManualAttention: 'Needs a check',
}

/**
 * The claim state to show beside a cashback voucher, or undefined for a Sell
 * coupon, whose claims are counted from this device's own rows instead.
 *
 * A status this build does not know reads "Status unknown". Rendering an
 * unknown string would show whatever the portal sent, untranslated.
 */
export function cashbackClaimLabel(row: WalletTransaction): string | undefined {
  if (row.type !== 'cashback') return undefined
  if (!row.cashbackStatus) return CLAIM_LABELS.Unclaimed
  return CLAIM_LABELS[row.cashbackStatus] ?? 'Status unknown'
}
