import type { Voucher } from '@imani/voucher-send'
import type { TransactionRow, VoucherRow } from '@imani/wallet-storage'

import { getWallet, listTransactions, listVouchers, notifyWalletChanged } from './wallet'
import { legacyApi } from './legacyBridge'
import { couponsFor, issuerKey, toMerchants, toVoucher, type Merchant } from './merchants'
import { newBundleId } from './bundleId'
import { merchantStatus } from './merchant'
import { getSigner } from './nap'
import { hasSelfLockedProof } from './selfLockedCoupons'
import { spentTokenIds, withoutSpent } from './spentCoupons'
import { buildPaymentTransaction, buildSentTransaction, type GiftLinkRecord } from './transactions'
import { sendTransferSignature } from './transferSignature'
import { creditableFaceValue, parseVoucherToken } from './voucherToken'
import { publishTx } from './txRecords'
import { sendFaceOf, splitOf } from './sendFace'
import { OWN_STALL_COPY, giftExclusion } from './giftLink'
import { FULLY_REDEEMED_STATUS, VoucherFullyRedeemedError, isVoucherFullyRedeemed } from './fullyRedeemed'
import { VoucherPaymentRefundedError, holderCardPaymentState, isUnspendable, refusalOf } from './cardPaymentState'
import { cardReferenceOfRow } from './cardVoucherRef'
import type { NUT18VRequest } from './nap'
import { tokenIdFrom } from '../../packages/wallet-storage/src/tokenId'
import { carryExpiryReminders } from './expiryReminders'
import { withSpend } from './receiveGate'
import { PENDING_SEND_LIFETIME_MS as SEND_LIFETIME, pendingBundlesKey, pendingSendsKey } from './inFlightMoney'
import { checkoutHeldTokenIds } from './checkoutCodeRecords'
import { cashlinkHeldTokenIds } from './cashlinkIntents'
import {
  INTENT_ARRIVAL_GRACE_MS,
  forgetSendIntent,
  gatewayAnswered,
  historyMatches,
  historyTime,
  keyForSend,
  loadSendIntents,
  pendingIntentVoucher,
  type HistorySend,
  type IntentPending,
  type SendIntent,
} from './sendIntent'
import {
  RequestAlreadyPaidError,
  isSettledSend,
  rememberSettledSend,
  settledAgainstRequest,
} from './settledSends'

/**
 * The money decisions now live in `@imani/wallet-core`.
 *
 * They moved because the wallet API (#3) has to give the same answers as the
 * app, and two implementations of "what does this spend cost" is a class of bug
 * that cannot be tested away. Re-exported here rather than repointing forty
 * call sites: this file is still where a reader looks for the send path, and
 * the package is where the decisions are made.
 */
export {
  minSplitStep,
  checkSplittable,
  selectVouchers,
  planParts,
  splitObstacle,
  passedOver,
  type SplitCheck,
  type SendPart,
  type SendPlan,
} from '@imani/wallet-core'
import { chooseSpend, passedOver, splitObstacle, withinPartCap, tooManyPartsMessage, DEFAULT_BUNDLE_MAX_PARTS, type SendPart } from '@imani/wallet-core'
import type { SendEvidence } from '@imani/receipts'

// #552: the cap and its refusal live in wallet-core, so the API's `planSpend` applies the same rule.
export { tooManyPartsMessage, DEFAULT_BUNDLE_MAX_PARTS }

/** Why a bundle was refused for a card voucher, in the badge's terms (gateway-core#221). */
function refundedReason(status: 'refunded' | 'partly_refunded' | 'disputed'): string {
  if (status === 'disputed') return 'A voucher in it can’t be spent while its card payment is disputed.'
  if (status === 'partly_refunded') {
    return 'Part of a voucher’s card payment was refunded, so it can’t be spent for that much.'
  }
  return 'A voucher in it can’t be spent: its card payment was refunded.'
}

/**
 * Paying a merchant's voucher payment request.
 *
 * This follows imani-apps' OWN send path, which is not the one this file
 * originally reached for. Their send screen (`voucher/js/send.js`) drives
 * `bundleSendOrchestrator` → `shared/atomicSendIntegration.js` →
 * `api.initiateAtomicSend` → **`POST /api/v1/atomic-send`**: one escrowed
 * server-side saga that does the split, sends the NIP-17 DM, and hands back a
 * `keep_token` for the change. It does NOT drive VoucherSender, and it does not
 * call the split endpoints to spend.
 *
 * Two things that cost a session to learn, both verified against the running
 * stack rather than read off a controller:
 *
 *  - `/api/v1/wallet/vouchers/split[/preview]` are refused by customer-wallet's
 *    self-custody guard ("its request is routing to the wrong tier"), and
 *    `VoucherSender.send()` calls them unconditionally — even for an exact-value
 *    match — so that route could never complete a payment here.
 *  - `api.splitPreview` in the vanilla app is a **UI affordance only**. Its
 *    result (`splitPreviewData`) is cached and never read, and its catch block
 *    just hides a rounding hint. A failing preview never blocks a send there;
 *    ours treated it as fatal.
 *
 * `/api/v1/atomic-send` lives on account-app, not customer-wallet — see the
 * proxy note in vite.config.ts. `window.api` is imani-apps' own client, already
 * loaded as a classic script by legacyBridge, so this reuses their request
 * building, NIP-98 signing and idempotency rather than re-rolling any of it.
 */

/**
 * How many dead sends a retry walks past on one coupon before giving up. Each is one earlier
 * press of Pay that failed with the coupon untouched; more than a handful means something else
 * is wrong, and the FAILED answer is then shown as it is.
 */
const MAX_DEAD_REPLAY_SKIPS = 5

/** Dead and harmless to walk past: the mint moved nothing, so the coupon is still spendable. */
const DEAD_STATES = ['FAILED', 'SPLIT_ERROR', 'EXPIRED', 'CANCELLED']
/** Failures that say the coupon itself is spent or capped. A fresh key would fail the same way. */
const COUPON_GONE_CODES = ['SOURCE_PROOFS_NOT_UNSPENT', 'PHANTOM_SPEND', 'SPLIT_PROOFS_SPENT']

/**
 * An initiate answered with a dead send. A NEW send is never terminal at initiate (it starts
 * INITIATED and is split asynchronously), so a terminal-failed answer can only be the gateway
 * replaying an earlier send under the same idempotency key.
 */
export function isDeadReplay(answer: unknown): boolean {
  if (!answer || typeof answer !== 'object') return false
  const a = answer as SendStatus
  if (!DEAD_STATES.includes(String(a.status))) return false
  if (a.error_code && COUPON_GONE_CODES.includes(a.error_code)) return false
  return !isVoucherFullyRedeemed(a)
}

/**
 * Saga states the gateway will not move on from by itself. Mirrors gateway-core's
 * `SendState.isTerminal()`.
 *
 * #552: this used to be imani-apps' list, which also named DM_ERROR, SPLIT_ERROR and
 * RECLAIM_READY. The gateway retries the first two and returns the third to the sender by
 * itself, so the wallet gave up on sends the gateway went on to deliver: on 2026-11-07 a part
 * whose relay publish failed once was delivered 57 s later, while the wallet had already called
 * it failed, tried to reclaim it and stopped the bundle.
 */
const TERMINAL = ['COMPLETED', 'FAILED', 'EXPIRED', 'RECLAIMED', 'CANCELLED']

/**
 * States in which the gateway is retrying a step that failed (gateway-core's `isRetryable()`).
 * The live wait gives these longer: `retryStuckDmDeliveries` runs every two minutes by default.
 */
const GATEWAY_RETRYING = ['SPLIT_ERROR', 'DM_ERROR', 'DM_RETRY_PENDING']

/**
 * Delivery gave up, and the gateway is sending the token back to the sender by NIP-17 self-DM
 * (`SendReclaimService`, fired on entering this state). Not terminal: RECLAIMED follows. The
 * wallet must not reclaim it as well, or the same money arrives twice.
 */
const RETURNING = 'RECLAIM_READY'

/** Whether the wait for a send can stop: the gateway has a final answer, or is giving it back. */
function isSettledAnswer(status: SendStatus): boolean {
  const state = String(status.status)
  return TERMINAL.includes(state) || state === RETURNING
}

export type SendStatus = {
  status?: string
  keep_token?: string
  /** Face value of the change, authoritative — the split may round. */
  keep_face_value?: number
  is_full_send?: boolean
  /**
   * sha256(send token)[:32], the gateway's delivery-correlation id. The one
   * identifier for this transfer that the recipient can also compute, which is
   * what the sender's signature (#91) is keyed on. Absent from older gateways.
   */
  sent_voucher_id?: string
  /** Spec 049: the sent proofs for the payer's receipt. Absent from older gateways. */
  send_evidence?: SendEvidence | null
  send_evidence_state?: string
  error?: string
  error_message?: string
  /** Why a FAILED send failed. `VOUCHER_FULLY_REDEEMED` is the mint's 90025 (cashu-mint#540). */
  error_code?: string
  /**
   * #461: set by a gateway that answers an initiate with a send it already had for this
   * idempotency key. Such an answer describes an EARLIER send, never this one.
   */
  idempotent_replay?: boolean
  /** #461: sha256(source token)[:32] of the send the gateway is describing, when it says. */
  token_fingerprint?: string
}

/**
 * The send failed because the mint's redemption cap refused the coupon (cashu-mint#540, 90025).
 *
 * Not reclaimed: the mint signed nothing, so the source row still holds the holder's proofs, and
 * the reclaim endpoint refuses a FAILED send anyway. The row is marked `fully_redeemed` so it is
 * never offered for a payment again (a retry is refused the same way) and is listed for "Swap back
 * to sats" instead. Never throws: the caller's job is to report the refusal, which a failed write
 * must not replace.
 */
async function markFullyRedeemed(
  wallet: ReturnType<typeof getWallet>,
  pending: Pick<PendingSend, 'tokenId' | 'sendId' | 'voucherId'>,
): Promise<void> {
  try {
    const row = await wallet.getVoucher(pending.tokenId)
    if (!row) return
    await wallet.saveVoucher({
      ...row,
      status: FULLY_REDEEMED_STATUS,
      updated_at: new Date().toISOString(),
    } as Parameters<typeof wallet.saveVoucher>[0])
    notifyWalletChanged()
  } catch (error) {
    console.error('[pay] could not mark a fully redeemed coupon', pending.sendId, error)
  }
}

/**
 * The sats backing a token, straight from its proofs.
 *
 * `sumTokenProofs` is a classic-script global from imani-apps' shared/format.js,
 * which legacyBridge has loaded by the time any of this runs. Used for the
 * change coupon after a split, because the status response carries
 * `keep_face_value` but no keep-side sats, and a proof-summed figure is the
 * mint's actual answer rather than our arithmetic about it. Returns null for
 * compressed tokens, hence the caller's fallback.
 */
function satsInToken(token: string): number | null {
  const sum = (globalThis as unknown as Record<string, unknown>).sumTokenProofs
  if (typeof sum !== 'function') return null
  const value = (sum as (t: string) => number | null)(token)
  return typeof value === 'number' && value > 0 ? value : null
}

/**
 * What to tell the user about their voucher when a send ended without delivering and without
 * anything to give back. Keyed on gateway-core's `error_code` (#117).
 */
export function unreclaimableNote(status: SendStatus, sendId: string): string {
  switch (status.error_code) {
    case 'SPLIT_NEVER_SIGNED':
      // The mint never signed the split: inputs are unspent, nothing left the wallet.
      return ' The send did not go through. Your voucher is still in your wallet.'
    case 'SOURCE_PROOFS_NOT_UNSPENT':
      return ' The send did not go through: the mint reports this voucher was already spent.'
    case 'PHANTOM_SPEND':
    case 'SPLIT_PROOFS_SPENT':
      return (
        ` The send did not go through, but an earlier attempt already spent this voucher at` +
        ` the mint. It could not be returned automatically (send ${sendId}).`
      )
    default:
      return ''
  }
}

export const POLL_ATTEMPTS = 40
export const POLL_INTERVAL_MS = 500
/**
 * #552: how long the live wait keeps going while the gateway reports a retry
 * (`GATEWAY_RETRYING`), counted from the start of the wait. Past gateway-core's default
 * two-minute DM retry sweep, so a part whose relay publish failed once is seen through to its
 * delivery and the bundle goes on, instead of stopping part-paid.
 */
export const RETRY_WAIT_MS = 150_000
/** Reads during that longer wait are spaced out: the answer changes on the gateway's sweep. */
export const RETRY_POLL_INTERVAL_MS = 2_000

/**
 * Swap a coupon's token for a replacement (split change, or a reclaimed token).
 *
 * `token_id` is content-derived, so a new token means a new key: the old row has
 * to go and the new one has to carry a recomputed id, or the row ends up
 * claiming a token_id that does not hash to its own token.
 *
 * Addressed by `tokenId` — the store's primary key — NOT by `voucher_id`. This
 * used to resolve the row with `getVoucherByVoucherId`, which is an index-only
 * lookup, and `toVoucher` hands callers `voucher_id: row.voucher_id ??
 * row.token_id`. So for a row stored without a voucher_id the lookup was handed
 * a token_id, matched nothing, and returned null — the removal below silently
 * no-opped, leaving the just-spent coupon in the wallet at full face value while
 * `{...row}` spread nothing and the change row lost its issuer, unit and
 * decimals. `couponsFor`'s doc in merchants.ts already spells out why voucher_id
 * cannot address one coupon: it is the issuance id, kept by every row split
 * from the same voucher (this change row included), so even a hit could have
 * returned the wrong row.
 *
 * Exported for tests: this is the money-losing path and it is worth pinning.
 */
export async function replaceVoucherToken(
  wallet: Pick<ReturnType<typeof getWallet>, 'getVoucher' | 'removeVoucher' | 'saveVoucher'>,
  tokenId: string,
  token: string,
  faceValue?: number,
): Promise<void> {
  const row = await wallet.getVoucher(tokenId)
  if (row) {
    await wallet.removeVoucher(tokenId)
  } else {
    console.error('[pay] no row for the coupon being replaced; key:', tokenId)
  }
  await writeTokenRow(wallet, row, tokenId, token, faceValue)
}

/**
 * Write `token` as a coupon row modelled on `row` (the source coupon it came from). Used by
 * `replaceVoucherToken`, and by an aborted bundle (#552) whose part comes back as two tokens:
 * the change and the reclaimed send half, both from the one source row.
 */
async function writeTokenRow(
  wallet: Pick<ReturnType<typeof getWallet>, 'saveVoucher'>,
  row: Awaited<ReturnType<ReturnType<typeof getWallet>['getVoucher']>> | null | undefined,
  tokenId: string,
  token: string,
  faceValue?: number,
): Promise<void> {
  if (!row) {
    // Should not happen now the key is the primary key, and it must never be
    // silent: the replacement below still runs, because dropping the change
    // token would lose real money.
  }

  // The sats must move with the face value. A coupon that keeps its old
  // token_amount after a partial spend claims backing it no longer has, and
  // since face is re-derivable as round(token_amount × issuance_ratio), a stale
  // sats figure re-inflates the face value on the next read — imani-apps'
  // "25 XAF credited as 5000" bug. Proof sum first (the mint's own answer),
  // pro-rata second, matching what the vanilla send screen writes back.
  const sats =
    satsInToken(token) ??
    (typeof row?.token_amount === 'number' &&
    typeof row?.face_value === 'number' &&
    row.face_value > 0 &&
    faceValue !== undefined
      ? Math.round(row.token_amount * (faceValue / row.face_value))
      : row?.token_amount)

  const newTokenId = await tokenIdFrom(token)
  await wallet.saveVoucher({
    ...row,
    token_id: newTokenId,
    // No `voucher_id` override. The spread already carries the row's own, and
    // the old override wrote whatever id the caller happened to hold — which,
    // for a row without one, was a token_id masquerading as a voucher_id.
    token,
    ...(faceValue === undefined ? {} : { face_value: faceValue }),
    ...(sats === undefined ? {} : { token_amount: sats, amount: sats }),
    status: 'active',
    updated_at: new Date().toISOString(),
  } as Parameters<typeof wallet.saveVoucher>[0])
  // #265/#269 review: the change keeps the coupon's expiry, so it keeps what the customer was
  // already told about it: no second "expires in N days" entry and no banner back. Never throws.
  carryExpiryReminders(tokenId, newTokenId)
}

/** Whether the gateway gave up delivering this send and is giving (or has given) it back. */
function isReturnedSend(status: SendStatus): boolean {
  return status.status === RETURNING || status.status === 'RECLAIMED'
}

/**
 * The local side of a send the gateway gave back to the sender instead of delivering (#552).
 *
 * The split already spent the source coupon's proofs. What is left of them is the change
 * (`keep_token`), which only this wallet can claim, and the part that was meant for the
 * recipient, which the gateway returns by a NIP-17 DM to the sender (`SendReclaimService`) and
 * dm-poll receives like any other coupon. So the source row becomes the change, or goes on a
 * full send, and nothing else is written here: writing the returned part as well would list it
 * twice once its DM arrives.
 *
 * The wallet never asks the gateway to reclaim. A reclaim of a part the gateway was still
 * retrying raced that retry (the token could reach the recipient and come back to the sender
 * at once), and the old reclaim replaced the source with the returned part, dropping the change.
 *
 * Returns the note for the user. Never throws: the caller is reporting a send that did not go
 * through, and a failed write must not replace that.
 */
async function settleReturnedSend(
  api: { ackKeepToken(sendId: string): Promise<void> },
  wallet: ReturnType<typeof getWallet>,
  payer: string,
  pending: PendingSend,
  status: SendStatus,
): Promise<string> {
  const returning =
    ' It was not delivered, and the gateway is returning the voucher to your wallet:' +
    ' it shows up again in a moment.'
  // #461: an answer about some other send is never applied to this coupon.
  const replay = replayedSendReason(payer, pending, status)
  if (replay) {
    console.error('[pay] not applying a returned send, coupon kept:', pending.sendId, replay)
    return returning
  }
  try {
    const source = await wallet.getVoucher(pending.tokenId)
    // Already applied (another tab, or a reconcile racing the live path).
    if (!source) return returning
    if (status.keep_token) {
      await replaceVoucherToken(
        wallet,
        pending.tokenId,
        status.keep_token,
        status.keep_face_value ?? pending.sourceFaceValue - pending.amount,
      )
    } else if (status.is_full_send === true) {
      if (!(await wallet.removeVoucher(pending.tokenId))) {
        console.error('[pay] returned full send: coupon was not removed, key:', pending.tokenId)
      }
    } else {
      // Neither change nor a full send: nothing says what the source is worth now, so it stays.
      // A coupon shown but spent is refused by the mint on its next use; one deleted while it
      // still holds value is money the customer cannot see.
      console.error('[pay] returned send without its change, coupon kept:', pending.sendId)
      return returning
    }
    notifyWalletChanged()
  } catch (error) {
    console.error('[pay] could not apply a returned send', pending.sendId, error)
    return returning
  }
  // After the local write, never before, exactly as `settleSend` does.
  await api.ackKeepToken(pending.sendId).catch(() => {})
  return returning
}

/**
 * A send whose outcome we never saw.
 *
 * Everything `settleSend` needs, because by the time this is read back the
 * coupon, the merchant and the request are all long out of scope. Stored rather
 * than re-derived: the source coupon is exactly what a settle DELETES, so a
 * record that pointed at it by lookup would be unreadable in the one case that
 * matters.
 */
export interface PendingSend {
  sendId: string
  /** Primary key of the source row — see `replaceVoucherToken`. */
  tokenId: string
  /** Minor units actually paid, never the coupon's face value. */
  amount: number
  unit: string
  decimals: number
  /** Issuer of the coupon being spent — NEVER the person it was sent to. */
  merchantPubkey: string
  merchantName?: string
  /**
   * Set only on a customer-to-customer send; absent means this is a payment to
   * the merchant named above. It is what makes `settleSend` write a 'sent' row
   * instead of a 'payment' one, and it is stored rather than re-derived for the
   * same reason as everything else here: by reconcile time the recipient is
   * long out of scope, and a name resolved from kind-0 may be unreachable.
   */
  recipientPubkey?: string
  recipientName?: string
  /**
   * Set on a payment of a merchant's request, so a second payment of the same request can be
   * refused while this one is unconfirmed (#128). A redemption has no `recipientPubkey`.
   */
  paymentRequestId?: string
  voucherId?: string
  memo?: string
  /**
   * Set when this send was one part of a bundle, so the history can show three
   * rows as one send of the total rather than three unexplained ones. Carried
   * on the pending record because a reconcile finishing a part on the next
   * login has no other way back to the bundle it belonged to.
   */
  bundleId?: string
  /** Source coupon's face, for the change when the gateway omits keep_face_value. */
  sourceFaceValue: number
  at: number
  /**
   * Set on a send to a gift LINK key (claim links phase 4, spec 3.3). Stored on the pending send so a
   * send settled late by `reconcilePendingSends` still writes the link onto its row, and still
   * skips the ADR 0014 transfer signature (Q7).
   */
  link?: GiftLinkRecord
}

// Same `imani-wallet:` prefix and pubkey scoping as the profile, merchant and
// payment-request records.
// Defined in inFlightMoney.ts, which logout reads to refuse while one is live.
const pendingKey = pendingSendsKey

/**
 * How long an unconfirmed send is still taken to be in flight. The saga's own expiry is well
 * inside it, so a send still unanswered after this is one that is never going to answer (#127).
 */
const PENDING_SEND_LIFETIME_MS = SEND_LIFETIME

function isStillInFlight(send: PendingSend): boolean {
  return Date.now() - send.at < PENDING_SEND_LIFETIME_MS
}

/** The pending sends that still hold their coupon and their recipient back (#128). */
function inFlightSends(payer: string): PendingSend[] {
  return loadPendingSends(payer).filter(isStillInFlight)
}

/**
 * What a pre-rename build wrote. These two fields were `farmerPubkey` and
 * `farmerName` until the merchant rename, and a send in flight across the
 * upgrade is read back by the new code.
 *
 * ponytail: read-side fallback rather than a migration pass — nothing else reads
 * this record, and the whole store is capped at 20 entries with a lifetime of one
 * saga. Delete both this type and the coalesces in `loadPendingSends` once no
 * wallet can still be mid-send from a build that predates the rename.
 */
type LegacyPendingSend = PendingSend & { farmerPubkey?: string; farmerName?: string }

export function loadPendingSends(pubkey: string): PendingSend[] {
  try {
    const raw = localStorage.getItem(pendingKey(pubkey))
    if (!raw) return []
    const parsed = JSON.parse(raw) as LegacyPendingSend[]
    if (!Array.isArray(parsed)) return []
    // Normalised HERE and nowhere else, so `settleSend` and
    // `reconcilePendingSends` only ever see the current field names. Without it
    // an in-flight send settles with `merchantId: undefined` and the finished
    // transaction loses the counterparty it was paid to.
    return parsed
      .filter((p) => typeof p?.sendId === 'string')
      .map((p) => ({
        ...p,
        merchantPubkey: p.merchantPubkey ?? p.farmerPubkey,
        merchantName: p.merchantName ?? p.farmerName,
      }))
  } catch {
    return []
  }
}

function savePendingSends(pubkey: string, sends: PendingSend[]): void {
  if (sends.length === 0) localStorage.removeItem(pendingKey(pubkey))
  else localStorage.setItem(pendingKey(pubkey), JSON.stringify(sends))
}

/** Records a send we stopped waiting for. Keyed on send id, so a retry overwrites. */
function rememberPendingSend(pubkey: string, pending: PendingSend): void {
  const others = loadPendingSends(pubkey).filter((p) => p.sendId !== pending.sendId)
  savePendingSends(pubkey, [pending, ...others].slice(0, 20))
}

/**
 * Drops a send whose outcome we did watch, terminal either way.
 *
 * The ledger exists for sends nobody saw the end of. Leaving a finished one in
 * it costs a pointless status call on every login, and worse: a settled send
 * gets settled again. `settleSend` bails safely when the source coupon is
 * already gone, but it still re-acks the keep token, so the next login would
 * report finishing work that finished seconds after the tap.
 */
function forgetPendingSend(pubkey: string, sendId: string): void {
  savePendingSends(
    pubkey,
    loadPendingSends(pubkey).filter((p) => p.sendId !== sendId),
  )
}

/**
 * Settle the local side of a COMPLETED send.
 *
 * The proofs are already gone from the source coupon: either the whole thing was
 * sent, or the backend split it and handed back the change as keep_token.
 * Acknowledging lets the backend erase its copy, so it must come after the local
 * write, never before.
 *
 * Shared by the live path and `reconcilePendingSends` deliberately — two
 * settle implementations would be two chances to get the change coupon wrong,
 * and that is the money-losing edit in this file.
 *
 * Returns false when the source row is already gone, which means a settle has
 * happened before (another tab, or a reconcile racing the live path). Bailing
 * there is not fussiness: `replaceVoucherToken` spreads the row it found, so a
 * second pass would rewrite the change coupon from `null` and strip its issuer,
 * unit and decimals.
 */
/**
 * What the RECEIVER will credit for the part this send delivered, in the
 * signed voucher's own unit and decimals, so the sender signs the figures the
 * receiver compares and the receipt can carry its commitment (#91).
 *
 * The receiver's figure is `creditableFaceValue` of the token it gets, which
 * is round(sent sats x ratio), clamped to the face. The sent sats are the
 * gateway's split rule: the whole source token on a full send (no change
 * came back), else what gateway-core's split takes for `amount` (`splitOf`:
 * the fewest sats worth it on a PROPORTIONAL coupon, the configured FLOOR
 * otherwise, falling back to floor(amount / ratio)). On a fractional ratio that
 * can differ from `amount`, and signing `amount` then drops every such receipt
 * to the bare form. Undefined when the source token does not parse (plain
 * ecash), and the caller signs what it asked for, as before.
 */
export function signedPartOf(
  sourceToken: string | undefined,
  amount: number,
  fullSend: boolean,
): { amount: number; unit: string; decimals: number } | undefined {
  if (!sourceToken) return undefined
  try {
    const parsed = parseVoucherToken(sourceToken)
    const { issuanceRatio, unit, faceDecimals } = parsed.voucher
    if (!(issuanceRatio > 0)) return undefined
    // The gateway's own split of `amount` (sendFace.ts), which rounds a PROPORTIONAL coupon's part
    // UP to the fewest sats worth it (#114). This read FLOOR, so on NGN (about 128 kobo per sat)
    // the signed figure fell up to a sat short of what the receiver credits.
    const split = fullSend ? undefined : splitOf(parsed, amount)
    const sats = fullSend
      ? parsed.tokenAmount
      : Math.min(parsed.tokenAmount, split?.sendSats ?? Math.floor(amount / issuanceRatio + 1e-9))
    const { faceValue } = creditableFaceValue({ ...parsed, tokenAmount: sats })
    return { amount: faceValue, unit, decimals: faceDecimals }
  } catch {
    return undefined
  }
}

/**
 * Why a COMPLETED answer is NOT this send's own completion, or undefined when it is (#461).
 *
 * The rule this enforces: a coupon is deleted only when this exact token was consumed by this
 * exact send. A gateway that replays an idempotency key answers with the EARLIER send's state,
 * and before this `settleSend` took that as its own: no keep_token (the original's change had
 * been acked and cleared), so it took the full-send branch and deleted the change coupon, whose
 * proofs never left the wallet. Any doubt here leaves the coupon alone: a coupon that is shown
 * but already spent is refused by the mint on its next use, a coupon deleted while unspent is
 * money the customer cannot see.
 */
export function replayedSendReason(
  payer: string,
  pending: Pick<PendingSend, 'sendId' | 'tokenId'>,
  status: SendStatus,
): string | undefined {
  if (isSettledSend(payer, pending.sendId)) return 'this wallet already settled that send'
  if (status.idempotent_replay === true) return 'the gateway replayed an earlier send'
  if (status.token_fingerprint && status.token_fingerprint !== pending.tokenId) {
    return 'the gateway describes a send of a different coupon'
  }
  // A partial send whose change is missing. A real one hands the change back until it is acked,
  // and once acked the source row is already replaced (caught above as "already settled").
  if (!status.keep_token && status.is_full_send === false) {
    return 'a partial send came back without its change'
  }
  return undefined
}

/**
 * Spec 049: keep the payer's receipt evidence for a COMPLETED send. NEVER THROWS, never awaited
 * by the settle. The pending receipt is saved durably BEFORE the gateway is told it may erase the
 * evidence. A bare idempotent COMPLETED answer carries no evidence, so the full status is read once.
 */
async function captureReceipt(
  api: { ackSendEvidence?(sendId: string): Promise<void> },
  pending: PendingSend,
  status: SendStatus,
  fullStatusLater?: () => Promise<SendStatus | undefined>,
): Promise<void> {
  try {
    let s = status
    if (!s.send_evidence && !s.send_evidence_state && fullStatusLater) {
      s = (await fullStatusLater()) ?? status
    }
    if (!s.send_evidence && !s.send_evidence_state) return
    const receipts = await import('./receipts')
    const outcome = await receipts.captureSendEvidence({
      sendEvidence: s.send_evidence ?? null,
      sendEvidenceState: s.send_evidence_state ?? null,
      payeeKey: pending.recipientPubkey ?? pending.merchantPubkey,
      reference: pending.paymentRequestId ?? null,
      // FR-002a: what the payment was for, signed into the receipt so the payee's scan shows it.
      memo: pending.memo ?? null,
      paidAt: Math.floor((pending.at || Date.now()) / 1000),
      txId: `${pending.recipientPubkey ? 'sent' : 'payment'}:${pending.tokenId}`,
      sendId: pending.sendId,
    })
    if ((outcome === 'captured' || outcome === 'duplicate' || outcome === 'no_receipt') && s.send_evidence) {
      await api.ackSendEvidence?.(pending.sendId).catch(() => {
        // harmless: the gateway's retention expires it
      })
    }
  } catch (error) {
    console.warn('[pay] receipt evidence not captured', (error as Error)?.name ?? 'error')
  }
}

async function settleSend(
  api: {
    ackKeepToken(sendId: string): Promise<void>
    ackSendEvidence?(sendId: string): Promise<void>
  },
  wallet: ReturnType<typeof getWallet>,
  payer: string,
  pending: PendingSend,
  status: SendStatus,
  /**
   * The transfer id, fetched AFTER the settle when the status in hand has
   * none (an idempotent initiate that answered COMPLETED at once). Never
   * awaited here, so a slow gateway cannot hold up the local row.
   */
  transferIdLater?: () => Promise<string | undefined>,
  /** The full status, read once AFTER the settle, for an answer that carried only `{ status }`. */
  fullStatusLater?: () => Promise<SendStatus | undefined>,
): Promise<number | false> {
  const spentTokenId = pending.tokenId
  // #461: never settle an answer that describes some other send. No removeVoucher, no row, no
  // ack (the ack belongs to the send that really completed).
  const replay = replayedSendReason(payer, pending, status)
  if (replay) {
    console.error('[pay] not settling a replayed send, coupon kept:', pending.sendId, replay)
    return false
  }
  const source = await wallet.getVoucher(spentTokenId)
  if (!source) {
    console.warn('[pay] source coupon already settled, skipping:', pending.sendId)
    await api.ackKeepToken(pending.sendId).catch(() => {})
    return false
  }
  // Read before the settle below removes or replaces the source row.
  const sourceToken = (source as { token?: string }).token
  const part = signedPartOf(
    sourceToken,
    pending.amount,
    !status.keep_token,
  )

  if (status.keep_token) {
    // Partial send: what comes back is the change. Prefer the server's
    // keep_face_value — the split can round, so a local subtraction is not
    // guaranteed to agree with the token actually issued.
    await replaceVoucherToken(
      wallet,
      spentTokenId,
      status.keep_token,
      status.keep_face_value ?? pending.sourceFaceValue - pending.amount,
    )
  } else {
    // Full send: the coupon is gone. Remove by its real key and say so loudly if
    // it did not match, because a silent no-op here leaves the customer looking
    // at a coupon they have already spent.
    const removed = await wallet.removeVoucher(spentTokenId)
    if (!removed) {
      console.error('[pay] spent coupon was not removed from the wallet, key:', spentTokenId)
    }
  }

  // Record the spend so the merchant's history shows both sides. Written after the
  // coupon settles, not before: a transaction row is a record, and the coupon is
  // the money. If this throws, the payment still happened and the coupon is
  // correctly gone — a missing history entry beats a phantom coupon, so it is
  // non-fatal but never silent.
  //
  // Which row depends on where the money went, and `recipientPubkey` is the only
  // thing that knows: same saga, same settle, two records. See
  // `buildSentTransaction` for why a send keeps the ISSUER in `merchantId`.
  // What left the coupon, which is up to a sat more than asked where a sat is worth more than a
  // minor unit (NGN): recording the request there made the balance fall by more than the history
  // said. See `recordedAmount`. Also what the done screen says was sent (#635).
  const taken = recordedAmount(sourceToken, pending.amount, status)
  try {
    const common = {
      tokenId: spentTokenId,
      amount: taken,
      unit: pending.unit,
      decimals: pending.decimals,
      merchantId: pending.merchantPubkey,
      merchantName: pending.merchantName,
      voucherId: pending.voucherId,
      memo: pending.memo,
      at: pending.at,
    }
    await wallet.addTransaction(
      pending.recipientPubkey
        ? buildSentTransaction({
            ...common,
            recipientPubkey: pending.recipientPubkey,
            recipientName: pending.recipientName,
            bundleId: pending.bundleId,
            // What the transfer signature below is keyed on, kept so it can
            // be rebuilt after a wipe (its nonce derives from our key and this).
            transferId: status.sent_voucher_id,
            link: pending.link,
          })
        : buildPaymentTransaction({ ...common, bundleId: pending.bundleId }),
    )
  } catch (error) {
    console.error('[pay] payment recorded at the gateway but not in local history', error)
  }

  // Sign the transfer for the recipient (#91), on a CUSTOMER-to-customer send
  // only. A payment request has no `recipientPubkey`, and a plain send to a
  // stall's key (which `sendVouchers` allows when it is the issuer) is asked
  // about with the same `merchantStatus` that `refuseIfWrongMerchant` uses: a
  // stall attests what it takes with a 7377 and would only hold a signature
  // that can never pair. 'unknown' (relay unreachable) skips too, costing the
  // receipt and nothing else.
  //
  // After the coupon has settled and the row is written, and NOT awaited:
  // neither call throws, and nothing they do can change the outcome of a send
  // the mint has already completed. Here rather than in the live path so a
  // send finished late by `reconcilePendingSends` is signed too.
  // NOT on a send to a gift link key (spec 3.3, Q7, pre-check build item 1): the signature's
  // `recipient` would name the link key, not whoever finally claims it, and its wrap is a second
  // message addressed to the link that the claimer would only have to ignore.
  if (pending.recipientPubkey && !pending.link) {
    const recipient = pending.recipientPubkey
    const sign = (transfer: string | undefined) =>
      merchantStatus(recipient).then((role) =>
        role === 'customer'
          ? sendTransferSignature({
              transfer,
              recipient,
              // What the receiver will credit, in the signed unit and
              // decimals, so the receipt can commit to it (see `signedPartOf`).
              amount: part?.amount ?? pending.amount,
              unit: part?.unit ?? pending.unit,
              decimals: part?.decimals ?? pending.decimals,
            })
          : false,
      )
    const signing =
      status.sent_voucher_id || !transferIdLater
        ? sign(status.sent_voucher_id)
        : transferIdLater().then(async (transfer) => {
            if (!transfer) return false
            // Onto the row written above, and into its backup, for the same D3
            // reason as there: a wiped sender rebuilds the signature from it.
            try {
              const merged = await wallet.updateTransaction(`sent:${spentTokenId}`, {
                transferId: transfer,
              } as unknown as Partial<TransactionRow>)
              if (merged) void publishTx(merged)
            } catch {
              // The receipt still goes out; only its recovery after a wipe is lost.
            }
            return sign(transfer)
          })
    // `sendTransferSignature` swallows its own failures, so this should never
    // fire. It is here because the promise is not awaited: if that contract
    // broke, the rejection would be unhandled, on a send that succeeded.
    void signing.catch((error) => console.error('[pay] transfer signature failed', error))
  }

  // Spec 049: the payer's receipt. Not awaited and never throws, so it can neither fail nor delay
  // the payment. Durable pending save first, the evidence ack only after it.
  // A bundle part is not a payment of its own: the bundle gets ONE receipt (`captureBundleReceipt`).
  if (!pending.bundleId) void captureReceipt(api, pending, status, fullStatusLater)

  // #461: remembered so a second payment of the same request, or a replayed answer naming this
  // send, is refused instead of settled again.
  rememberSettledSend(payer, {
    sendId: pending.sendId,
    tokenId: spentTokenId,
    paymentRequestId: pending.paymentRequestId,
    amount: pending.amount,
    at: Date.now(),
  })

  await api.ackKeepToken(pending.sendId).catch(() => {
    // Non-fatal: the backend expires its copy anyway, and the money has moved.
  })
  return taken
}

/**
 * Finish sends this wallet stopped waiting for.
 *
 * The poll below gives up after 20s, which is not a verdict on the payment: on
 * 2026-08-16 a saga blocked at the gateway for 7m48s and then completed
 * normally. Until this existed the send id was reported to the customer and then
 * forgotten, so a saga that finished late finished only at the gateway — the
 * merchant had the coupon, while the customer's wallet still listed a coupon whose
 * proofs the mint had burnt, showed no payment in its history, and left the
 * change (`keep_token`) unclaimed until the gateway cleared it 48 hours later.
 *
 * Run on login, beside the other reconciliations. Never throws: a wallet must
 * open whether or not the gateway is reachable.
 */
export function reconcilePendingSends(pubkey: string): Promise<number> {
  // One pass at a time per wallet. Login and a send can now both ask for one, and two passes
  // over the same entry would settle the same send twice.
  const running = reconcilesInFlight.get(pubkey)
  if (running) return running
  const pass = reconcileOnce(pubkey).finally(() => {
    reconcilesInFlight.delete(pubkey)
    // Spec 049: build receipts for payments now spent, and send what telemetry has. After the
    // sends are reconciled, so a send settled just now is captured first. Never throws.
    void import('./receipts').then(
      (r) => {
        r.installReceiptLifecycle()
        // FR-027c: checks made while offline go out at login and whenever the device is back online.
        r.installReceiptCheckFlushOnce()
        return r.settlePendingReceipts().then(() => r.flushReceipts())
      },
      () => undefined,
    )
  })
  reconcilesInFlight.set(pubkey, pass)
  return pass
}

const reconcilesInFlight = new Map<string, Promise<number>>()

async function reconcileOnce(pubkey: string): Promise<number> {
  // #552: atomic bundles first. Each is one record for all its parts, never dropped while its
  // state is unknown.
  const bundlesSettled = await reconcilePendingBundles(pubkey)
  // Spec 049: receipts for bundles settled before bundles captured them. Never awaited, never throws.
  void backfillBundleReceipts(pubkey)
  // #389: a send whose initiate answer was lost is only an intent: no send id, so nothing below
  // could ask about it. The gateway's history says whether it arrived; one that did joins the
  // pending ledger here and is settled by the loop below, in this same pass.
  await resolveSendIntents(pubkey)
  const pending = loadPendingSends(pubkey)
  if (pending.length === 0) return bundlesSettled

  let api: {
    getAtomicSendStatus(sendId: string): Promise<SendStatus>
    ackKeepToken(sendId: string): Promise<void>
    ackSendEvidence?(sendId: string): Promise<void>
  }
  try {
    api = (await legacyApi()) as never
  } catch (error) {
    console.error('[pay] cannot reconcile pending sends, API client unavailable', error)
    return 0
  }

  const wallet = getWallet()
  const unresolved: PendingSend[] = []
  let settled = 0

  for (const send of pending) {
    try {
      const status = await api.getAtomicSendStatus(send.sendId)

      if (!isSettledAnswer(status)) {
        // Still in flight at the gateway, retries included (#552). Keep waiting — but not forever: a send
        // the gateway no longer recognises would otherwise be retried on every
        // login for the life of the wallet. The saga's own expiry is well inside
        // this window, so anything still non-terminal after a week is a row that
        // is never going to answer.
        if (isStillInFlight(send)) unresolved.push(send)
        else console.error('[pay] giving up on a send that never reached a terminal state:', send.sendId)
        continue
      }

      if (status.status === 'COMPLETED') {
        if ((await settleSend(api, wallet, pubkey, send, status)) !== false) settled += 1
        continue
      }

      // cashu-mint#540: refused by the mint's redemption cap. Nothing moved, so there is
      // nothing to reclaim: the coupon is marked and offered for a swap back to sats.
      if (isVoucherFullyRedeemed(status)) {
        await markFullyRedeemed(wallet, send)
        console.warn(`[pay] pending send ${send.sendId} refused: coupon redeemed in full`)
        continue
      }

      // Not delivered. Same rule as the live path (#552): a send the gateway gave back has its
      // change applied here and its part returned by DM; any other end held nothing to return.
      const note = isReturnedSend(status)
        ? await settleReturnedSend(api, wallet, pubkey, send, status)
        : unreclaimableNote(status, send.sendId)
      console.warn(`[pay] pending send ${send.sendId} ended as ${status.status}.${note}`)
    } catch (error) {
      // A status call that fails is a network answer, not a payment answer —
      // keep the record and try again next login.
      console.error('[pay] could not check pending send', send.sendId, error)
      unresolved.push(send)
    }
  }

  savePendingSends(pubkey, unresolved)
  if (settled > 0) notifyWalletChanged()
  return settled + bundlesSettled
}

/** #389: the pending-send record of a person-to-person send, kept with its intent. */
function intentPendingOf(ctx: SendContext, candidate: Voucher): IntentPending | undefined {
  const row = ctx.rowOf.get(candidate)
  if (!row || ctx.link) return undefined
  return {
    tokenId: row.token_id,
    unit: candidate.face_unit ?? ctx.unit ?? '',
    decimals: candidate.face_decimals ?? 2,
    merchantPubkey: ctx.merchant.pubkey,
    ...(ctx.merchant.name && ctx.merchant.name !== ctx.merchant.pubkey ? { merchantName: ctx.merchant.name } : {}),
    ...(ctx.recipient.name ? { recipientName: ctx.recipient.name } : {}),
    sourceFaceValue: candidate.face_value ?? 0,
  }
}

/** How many of this wallet's latest sends one history read covers. */
export const INTENT_HISTORY_PAGE = 50

type HistoryApi = { getAtomicSendHistory?(limit?: number, offset?: number): Promise<unknown> }

function historyRows(answer: unknown): HistorySend[] | undefined {
  if (Array.isArray(answer)) return answer as HistorySend[]
  const wrapped = (answer as { sends?: unknown; items?: unknown } | null) ?? {}
  if (Array.isArray(wrapped.sends)) return wrapped.sends as HistorySend[]
  if (Array.isArray(wrapped.items)) return wrapped.items as HistorySend[]
  return undefined
}

/**
 * Resolve every stored send intent with the gateway (#389), on start and before logout.
 *
 * An intent is a send whose `POST /api/v1/atomic-send` went out and got no answer. Until this ran,
 * nothing asked the gateway what became of it: the pending-send reconcile reads send ids, and a
 * lost answer never gave one. So the intent sat as money in flight and refused logout for up to
 * its 24 h lifetime.
 *
 * Looked up, never re-sent. The gateway has no lookup by Idempotency-Key, and repeating the POST
 * with the same key replays a send that arrived, but STARTS one that never did: money would leave
 * without the customer asking twice. The sender's own history (`GET /atomic-send/history`) is a
 * read with no side effect, and gateway-core allows one active send per voucher, so a send of the
 * same recipient, amount and voucher made after the intent is this send.
 *
 * Three answers, two of them definite:
 * - in the history: the send arrived. Its id goes into the pending-send ledger (the loop after
 *   this settles it, or keeps waiting on it like any accepted send), and the intent is cleared.
 * - not in a history that reaches back past the intent, once a request could no longer be on its
 *   way (`INTENT_ARRIVAL_GRACE_MS`): it never arrived. Nothing moved; the intent is cleared, and
 *   pressing Send again is a new send.
 * - anything else (no gateway, a history that does not reach back far enough, inside the grace):
 *   unknown. The intent is kept, and logout stays off with copy that says so.
 *
 * Never throws.
 */
export async function resolveSendIntents(pubkey: string): Promise<{ arrived: number; neverArrived: number; unknown: number }> {
  const result = { arrived: 0, neverArrived: 0, unknown: 0 }
  const intents = loadSendIntents(pubkey)
  if (intents.length === 0) return result
  let history: HistorySend[] | undefined
  try {
    const api = (await legacyApi()) as unknown as HistoryApi
    if (api?.getAtomicSendHistory) history = historyRows(await api.getAtomicSendHistory(INTENT_HISTORY_PAGE, 0))
  } catch (error) {
    console.warn('[pay] could not read the send history to resolve unanswered sends', error)
  }
  if (!history) {
    result.unknown = intents.length
    return result
  }
  // A full page may stop short of an old intent; a short page is the whole history.
  const oldest = history.reduce((min, h) => Math.min(min, historyTime(h) ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)
  const reachesBack = (intent: SendIntent) => history!.length < INTENT_HISTORY_PAGE || oldest < intent.at
  const claimed = new Set(loadPendingSends(pubkey).map((p) => p.sendId))
  let rowsById: Map<string, VoucherRow> | undefined
  for (const intent of intents) {
    // Review: a send another intent already took in this pass (or one in the pending ledger) is not
    // this intent's. Without this, a second intent of the same identity was cleared as "arrived".
    const match = historyMatches(intent, history).find((h) => !claimed.has(h.send_id!))
    if (match?.send_id) {
      const sendId = match.send_id
      if (!claimed.has(sendId) && !isSettledSend(pubkey, sendId)) {
        let pending = intent.pending
        if (!pending) {
          // An intent written before #389 holds no source row. The coupon it was drawn on is
          // still here (nothing settled it), found by its voucher id.
          rowsById ??= await rowsByVoucherId()
          const row = rowsById.get(intent.voucherId)
          if (row) {
            pending = {
              tokenId: row.token_id,
              unit: row.face_unit ?? '',
              decimals: row.face_decimals ?? 2,
              merchantPubkey: row.issuer_id ?? '',
              sourceFaceValue: row.face_value ?? 0,
            }
          }
        }
        if (!pending) {
          console.error('[pay] an unanswered send arrived but its coupon is not here, kept:', sendId)
          result.unknown += 1
          continue
        }
        rememberPendingSend(pubkey, {
          sendId,
          tokenId: pending.tokenId,
          amount: intent.amount,
          unit: pending.unit,
          decimals: pending.decimals,
          merchantPubkey: pending.merchantPubkey,
          ...(pending.merchantName ? { merchantName: pending.merchantName } : {}),
          recipientPubkey: intent.recipientPubkey,
          ...(pending.recipientName ? { recipientName: pending.recipientName } : {}),
          voucherId: intent.voucherId,
          ...(intent.memo ? { memo: intent.memo } : {}),
          sourceFaceValue: pending.sourceFaceValue,
          at: intent.at,
        })
        claimed.add(sendId)
      }
      forgetSendIntent(pubkey, intent.key)
      result.arrived += 1
      continue
    }
    if (Date.now() - intent.at >= INTENT_ARRIVAL_GRACE_MS && reachesBack(intent)) {
      forgetSendIntent(pubkey, intent.key)
      result.neverArrived += 1
      continue
    }
    result.unknown += 1
  }
  return result
}

async function rowsByVoucherId(): Promise<Map<string, VoucherRow>> {
  const byId = new Map<string, VoucherRow>()
  try {
    for (const row of await listVouchers()) {
      if (row.voucher_id && (row.status ?? 'active') === 'active' && !byId.has(row.voucher_id)) byId.set(row.voucher_id, row)
    }
  } catch {
    // No rows: the intent stays unknown.
  }
  return byId
}

/**
 * The body for `POST /api/v1/atomic-send`.
 *
 * Extracted so the one invariant that matters can be tested without a gateway:
 * **the amount sent is the requested amount, never the coupon's face value.**
 *
 * gateway-core splits for `send.faceValue() != null ? send.faceValue() :
 * send.amount()` (AtomicSendService), so `faceValue` here IS the send amount.
 * Passing the source coupon's face value instead made a €2.50 request against a
 * €5.00 coupon complete as `is_full_send=true` — the merchant got the whole
 * coupon, the customer got no change, and the transaction row recorded €2.50
 * while €5.00 left the wallet. imani-apps passes `amount` and `faceValue` as the
 * same send amount (voucher/js/send.js:3380-3383); only unit and decimals
 * describe the source coupon.
 *
 * Exact-value payments cannot catch a regression here — when the request equals
 * the coupon, the right and wrong values are the same number.
 */
export function buildSendParams(
  candidate: Voucher,
  send: {
    /** Minor units to send FROM this coupon — a whole payment, or one part of one. */
    amount: number
    recipientPubkey: string
    memo?: string
    /**
     * Set on a merchant redemption, absent on a person-to-person send. That
     * single field is the whole difference between the two at the gateway, and
     * it is what comes back to the merchant as `request_id` on the DM so their
     * till can settle the right request — see `matchPayment`.
     */
    paymentRequestId?: string
    bundle?: BundleTag | null
  },
): Record<string, unknown> {
  return {
    token: candidate.token,
    amount: send.amount,
    recipientPubkey: send.recipientPubkey,
    memo: send.memo,
    faceValue: send.amount,
    faceUnit: candidate.face_unit,
    faceDecimals: candidate.face_decimals,
    voucherId: candidate.voucher_id,
    issuerId: candidate.issuer_id,
    ...(send.paymentRequestId ? { paymentRequestId: send.paymentRequestId } : {}),
    ...(send.bundle
      ? {
          bundleId: send.bundle.bundleId,
          bundleTotal: send.bundle.total,
          bundlePartIndex: send.bundle.index,
          bundlePartCount: send.bundle.count,
          // Format is not ours to choose: AtomicSendService rejects anything
          // but `${bundle_id}:${bundle_part_index}` with invalid_bundle_part_id.
          bundlePartId: `${send.bundle.bundleId}:${send.bundle.index}`,
          bundleAttempt: 0,
        }
      : {}),
  }
}

/** The slice of imani-apps' `api` client the send saga uses. */
type SendApi = {
  initiateAtomicSend(
    params: Record<string, unknown>,
    idempotencyKey?: string | null,
  ): Promise<{ send_id?: string; sendId?: string; status?: string }>
  getAtomicSendStatus(sendId: string): Promise<SendStatus>
  ackKeepToken(sendId: string): Promise<void>
  ackSendEvidence?(sendId: string): Promise<void>
}

/**
 * Bring up imani-apps' api.js as a classic script and, critically, its NIP-98
 * credentials — /api/v1/atomic-send is authenticated.
 */
async function sendApi(): Promise<SendApi> {
  const api = (await legacyApi()) as unknown as SendApi
  if (!api?.initiateAtomicSend) throw new Error('Gateway API client is not loaded.')
  return api
}

/**
 * This merchant's spendable coupons, each paired with the row behind it.
 *
 * `couponsFor` rather than a local filter, so every screen shares ONE definition
 * of "this merchant's coupons". The local filter was `v.issuer_id ===
 * merchant.pubkey`, comparing a raw issuer id against a VoucherGrouper-normalised
 * pubkey; every other comparison in the app lowercases first, so any row whose
 * issuer_id differed only in case was invisible while its coupon sat on the
 * merchant's card. It also filters expired coupons, which a send would have
 * failed on anyway.
 *
 * The ROW is kept beside each Voucher because `toVoucher` drops `token_id`, and
 * that is the only thing that can address one coupon in the store. Object
 * identity is safe as the map key because `selectVouchers` filters and sorts —
 * it never clones — so the candidates it returns are these same objects.
 *
 * Coupons still held by an unconfirmed send are left out (`withoutInFlight`, #128). The Send
 * and Pay screens apply the same filter to what they show, so the balance offered matches
 * what can be spent.
 */
async function spendableFrom(merchantPubkey: string, payer: string): Promise<{
  mine: Voucher[]
  rowOf: Map<Voucher, VoucherRow>
}> {
  // #402: a bearer split's change is locked to this wallet's own key, and gateway-core's send cannot
  // split a locked proof (LOCKED_VOUCHER_SPLIT_REQUIRES_HOLDER): a €1 send failed on a €7 change row
  // on staging, 2026-11-01. Unlock such rows first, so what the send draws on is ordinary coupons.
  // Never blocks: a row that could not be unlocked yet is simply left out below.
  await unlockSelfLockedFirst(payer)
  // #638 regression: restate dust rows before planning, not only on the DM catch-up, so a row
  // its token values at 0 is dropped here rather than leading a bundle the gateway aborts.
  await import('./couponFaceRepair').then((m) => m.restateOverstatedRowsNow()).catch(() => 0)
  const rows = withoutSelfLocked(withoutInFlight(couponsFor(await listVouchers(), merchantPubkey), payer))

  /**
   * Drop anything this wallet has already spent, according to its own
   * tombstones on the relay (#45).
   *
   * `couponsFor` filters on the LOCAL row's status, which is correct and is not
   * enough: a coupon spent on another device is still `active` here until this
   * device restores. Offering it produces `SOURCE_PROOFS_NOT_UNSPENT` at the
   * gateway, and `initiateOnFirstFree` below records what that costs on this
   * stack — a send failing after the split cannot be reclaimed, so the coupon
   * is stuck rather than merely refused.
   *
   * Only ever subtracts, and never blocks: an unreachable relay answers
   * `known: false`, `withoutSpent` returns the rows untouched, and the send
   * proceeds exactly as it did before this existed.
   */
  let spendableRows = rows
  try {
    const signer = getSigner()
    spendableRows = await withoutTombstoned(rows, signer.pubkey)
  } catch (error) {
    // A locked wallet has no pubkey to scope the read by. Not an error worth
    // failing a send over — the caller is mid-payment and the local filters
    // have already run.
    console.warn('[pay] could not check tombstones; offering the holding unchanged', error)
  }

  const rowOf = new Map<Voucher, VoucherRow>()
  const mine = spendableRows.map((row) => {
    const voucher = toVoucher(row)
    rowOf.set(voucher, row)
    return voucher
  })
  return { mine, rowOf }
}

/**
 * #402: unlock this wallet's self-locked coupon rows (a split's change) before a send draws on the
 * holding. Bounded, so a slow mint or gateway never holds a payment up for long; never throws.
 */
async function unlockSelfLockedFirst(payer: string): Promise<void> {
  try {
    const app = await import('./selfLockedCouponsApp')
    await Promise.race([app.unlockSelfLockedCouponsNow(payer), new Promise((r) => setTimeout(r, 15_000))])
  } catch {
    // Left for the catch-up sweep; the rows are left out of this send below.
  }
}

/**
 * #402: rows still holding a proof locked to this wallet's own key, left out of a send: the gateway
 * would refuse to split them, after the confirmation screen had promised the payment.
 */
function withoutSelfLocked(rows: VoucherRow[]): VoucherRow[] {
  let selfPub: string
  try {
    selfPub = getSigner().pubkey
  } catch {
    return rows
  }
  return rows.filter((row) => !row.token || !hasSelfLockedProof(row.token, selfPub))
}

/**
 * Drop every coupon this wallet has tombstoned on the relay (#45).
 *
 * The one filter `payRequest` spends through and the Pay screen describes
 * through (#169 review), so the screen's "a sooner voucher is not used" note
 * never names a coupon already spent on another device. Only ever subtracts:
 * an unreachable relay leaves the rows unchanged.
 */
export async function withoutTombstoned<T extends { token_id?: string }>(
  rows: T[],
  pubkey: string,
): Promise<T[]> {
  return withoutSpent(rows, await spentTokenIds(pubkey))
}

/**
 * Drop every coupon that is the source of a send still in flight (#128).
 *
 * Such a send may already have reached its recipient: its outcome is unknown, not failed. Its
 * coupon stays in the wallet until `reconcilePendingSends` settles it, and offering it again
 * let a second tap pay the same money twice, from a coupon the gateway had not yet refused.
 */
export function withoutInFlight(rows: VoucherRow[], payer: string): VoucherRow[] {
  const held = new Set(inFlightSends(payer).map((send) => send.tokenId))
  // #552: and every source coupon of an atomic bundle whose outcome is not known yet.
  for (const bundle of loadPendingBundles(payer)) for (const part of bundle.parts) held.add(part.tokenId)
  // #402: and every coupon behind a checkout code still outstanding.
  for (const id of checkoutHeldTokenIds(payer)) held.add(id)
  // #543: and every coupon a Cashlink being made on the direct path still draws on.
  for (const id of cashlinkHeldTokenIds(payer)) held.add(id)
  return held.size === 0 ? rows : rows.filter((row) => !held.has(row.token_id))
}

/**
 * Refuse a second payment to someone whose first is still unconfirmed (#128).
 *
 * Leaving the in-flight coupon out is not enough on its own: the second payment would simply
 * draw on another coupon and pay the same person twice. The screen locks its button too, but
 * a screen is easy to leave and come back to, so the rule that protects the money lives here,
 * at the one door it leaves by. Keyed on the payment request when there is one (a redemption),
 * otherwise on the recipient.
 */
function refuseIfUnconfirmedTo(ctx: SendContext): void {
  const unconfirmed = inFlightSends(ctx.payer).find((send) =>
    ctx.paymentRequestId
      ? send.paymentRequestId === ctx.paymentRequestId
      : send.recipientPubkey?.toLowerCase() === ctx.recipient.pubkey.toLowerCase(),
  )
  const bundle = loadPendingBundles(ctx.payer).find((b) =>
    ctx.paymentRequestId
      ? b.paymentRequestId === ctx.paymentRequestId
      : b.recipientPubkey?.toLowerCase() === ctx.recipient.pubkey.toLowerCase(),
  )
  if (bundle) {
    throw new SendOutcomeUnknownError(
      `Your last ${ctx.paymentRequestId ? 'payment of this request' : 'send to them'} is still sending ` +
        `(bundle ${bundle.bundleId}). Nothing has been sent this time. Check your history in a moment ` +
        'before trying again.',
      bundle.bundleId,
    )
  }
  if (!unconfirmed) return
  throw new SendOutcomeUnknownError(
    `Your last ${ctx.paymentRequestId ? 'payment of this request' : 'send to them'} is still going ` +
      `through (send ${unconfirmed.sendId}) and may already have arrived. Nothing has been sent ` +
      'this time — check your history in a moment before trying again.',
    unconfirmed.sendId,
  )
}

/**
 * Start the saga on the first candidate the gateway will accept.
 *
 * A coupon whose previous send is still in flight is refused outright ("An
 * active send already exists for voucher …"). On this stack that state is
 * permanent for any send that failed at DM delivery, since reclaim is
 * unavailable — so a single stuck coupon must not block a wallet that holds
 * seven good ones. Walk past the refused ones instead of failing on the first.
 */
async function initiateOnFirstFree(
  api: SendApi,
  candidates: Voucher[],
  rowOf: Map<Voucher, VoucherRow>,
  buildParams: (candidate: Voucher) => Record<string, unknown>,
  keyFor: (candidate: Voucher) => string,
  /** Told when the gateway answered for a key (accepted, or refused before anything moved). */
  answered: (key: string) => void = () => {},
): Promise<{ sendId: string; status: SendStatus; voucher: Voucher; sourceRow: VoucherRow }> {
  let lastRefusal: Error | null = null

  for (const candidate of candidates) {
    const baseKey = keyFor(candidate)
    let key = baseKey
    try {
      let initiated
      try {
        initiated = await api.initiateAtomicSend(buildParams(candidate), key)
        // A redemption's key is a pure function of (request, source token), so paying the same
        // request again after a send that FAILED replays that dead send: the gateway answers
        // FAILED at once and no new saga ever starts. Nothing is held on a dead send (it is not
        // reclaimable) and the coupon is still whole, so walk to the next key in a fixed
        // sequence. Deterministic, so a double-tap still converges on one key; the gateway's
        // one-active-send-per-voucher and request-already-paid guards still apply to each.
        for (let attempt = 1; attempt <= MAX_DEAD_REPLAY_SKIPS && isDeadReplay(initiated); attempt++) {
          answered(key)
          key = `${baseKey}~${attempt}`
          initiated = await api.initiateAtomicSend(buildParams(candidate), key)
        }
      } catch (error) {
        // #179: only a definite refusal frees the key. A lost answer keeps it, so the retry
        // (now, or after a reload) carries the SAME key and the gateway replays the first send.
        if (gatewayAnswered(error)) answered(key)
        // #461: gateway-core refuses a second send against a single-use request it saw paid.
        // Nothing moved, so this is the same refusal the local ledger gives, never a failure.
        if ((error as { code?: unknown } | null)?.code === 'request_already_paid') {
          answered(key)
          const requestId = buildParams(candidate).paymentRequestId
          throw new RequestAlreadyPaidError(typeof requestId === 'string' ? requestId : undefined)
        }
        throw error
      }
      answered(key)
      const sendId = initiated.send_id ?? initiated.sendId
      if (!sendId) throw new Error('Gateway accepted the send but returned no send id.')
      const sourceRow = rowOf.get(candidate)
      if (!sourceRow) throw new Error('Lost track of the voucher being spent.')
      // #461: the replay markers ride along with the status, so a replayed initiate that says
      // COMPLETED at once (and is never polled) is still recognised as someone else's send.
      const answer = initiated as SendStatus
      return {
        sendId,
        status: {
          status: initiated.status,
          ...(answer.idempotent_replay !== undefined ? { idempotent_replay: answer.idempotent_replay } : {}),
          ...(answer.token_fingerprint ? { token_fingerprint: answer.token_fingerprint } : {}),
        },
        voucher: candidate,
        sourceRow,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('active send already exists')) {
        lastRefusal = error instanceof Error ? error : new Error(message)
        console.warn('[pay] coupon busy, trying the next one:', candidate.voucher_id)
        continue
      }
      // A coupon whose stored expiry could not be read is offered FIRST, in
      // case it is about to lapse (#157). If a gateway refuses it as expired
      // at initiate, nothing has moved yet (no send row exists), so trying the
      // next coupon is safe and cannot double-send: each candidate has its own
      // idempotency key. Defensive only: gateway-core's initiate does not
      // check voucher expiry today (the mint refuses at the async split), and
      // such a coupon is now rare, since storage repairs an unreadable expiry
      // from the one signed into the token (expiryStorage.ts).
      if (/voucher has expired/i.test(message)) {
        lastRefusal = error instanceof Error ? error : new Error(message)
        console.warn('[pay] coupon refused as expired, trying the next one:', candidate.voucher_id)
        continue
      }
      throw error
    }
  }

  // Every candidate refused. If the last said "expired", say that: calling an
  // expired coupon "tied up in an unfinished send" would send the customer
  // looking for a send that does not exist.
  if (lastRefusal && /voucher has expired/i.test(lastRefusal.message)) throw lastRefusal

  // A bundle part is offered exactly one coupon — the plan's arithmetic is tied
  // to that coupon's face value, so there is nothing to walk on to. Saying
  // "every voucher" there would be a lie about a wallet that may hold plenty.
  throw new Error(
    `${
      candidates.length === 1
        ? 'That voucher is'
        : 'Every voucher from this merchant is'
    } tied up in an unfinished send. ${lastRefusal?.message ?? ''}`.trim(),
  )
}

/**
 * One status read, where a read that fails leaves the status as it was.
 *
 * A failed read says nothing about the send: the saga runs at the gateway whether or not
 * this wallet can reach it for a moment. Letting it throw reported a completed part as
 * "not sent" and told the customer to send the difference again, which paid it twice
 * (#125). An outcome still unknown when the polls run out is the "still going through"
 * answer below, and the pending ledger finishes it on the next login.
 */
async function readStatusOrKeepLast(api: SendApi, sendId: string, last: SendStatus): Promise<StatusRead> {
  try {
    return { status: (await api.getAtomicSendStatus(sendId)) ?? last }
  } catch (error) {
    return { status: last, unreadable: error }
  }
}

type StatusRead = { status: SendStatus; unreadable?: unknown }

/** An HTTP answer that will not change on the next read (a 4xx other than a timeout or 429). */
function isPermanentHttpError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
}

/** How long to wait before the next read: what a 429 asked for, never less than the poll interval. */
function nextReadDelayMs(unreadable: unknown): number {
  const retryAfterMs = (unreadable as { retryAfterMs?: unknown } | null)?.retryAfterMs
  return typeof retryAfterMs === 'number' ? Math.max(POLL_INTERVAL_MS, retryAfterMs) : POLL_INTERVAL_MS
}

/**
 * The gateway accepted the send and the wallet could not learn how it ended. NOT a failure:
 * the money may well have arrived, and must never be offered to send again. Typed, so a
 * bundle can tell this part apart from one that really failed.
 */
export class SendOutcomeUnknownError extends Error {
  constructor(
    message: string,
    readonly sendId: string,
    /**
     * #651: when set, the wallet is still checking in the background. Resolves with the result
     * once the gateway answers (a thrown "Not sent" arrives as an Error), or null if it never
     * does while the page is open. Never rejects.
     */
    readonly settled?: Promise<SendResult | Error | null>,
  ) {
    super(message)
    this.name = 'SendOutcomeUnknownError'
  }
}

/**
 * Wait for the saga to reach a terminal state, then settle the local side.
 *
 * Shared by the merchant-payment and person-to-person paths deliberately: this
 * is where the money is either recorded or lost, and two copies would be two
 * chances to get the change coupon wrong.
 */
async function awaitAndSettle(
  api: SendApi,
  payer: string,
  pending: PendingSend,
  initialStatus: SendStatus,
  /** Called once, when the gateway is first seen retrying this part (#552). */
  onRetrying?: () => void,
): Promise<number> {
  // ponytail: poll rather than subscribe. The saga also streams over SSE
  // (api.subscribeAtomicSendEvents), which is what the vanilla app uses — but
  // SSE on this stack drops with ERR_INCOMPLETE_CHUNKED_ENCODING (§11.4), and a
  // dropped stream would read as a stuck payment. Swap to SSE when that is
  // fixed; the terminal-state handling below is the same either way.
  // Written to the ledger BEFORE the wait, not after it. The ledger's whole job
  // is to survive a wallet that stops looking, and the loop below is where that
  // happens: twenty seconds with the screen open is twenty seconds in which the
  // app can be closed, backgrounded to death by Android, or killed. Until this
  // moved up, a send accepted by the gateway and then abandoned here left no
  // record anywhere — the coupon sat in the wallet at full face value while the
  // mint had already burned its proofs, and nothing on the next login went
  // looking. A bundle multiplies that window by its part count, which is what
  // brought it to light.
  // #461: an initiate that already says it is describing an earlier send is refused BEFORE it
  // is written to the pending ledger. Recorded, a later reconcile would read that send's status
  // by id, without the marker, and settle it as this wallet's own.
  const replayedAtInitiate = replayedSendReason(payer, pending, initialStatus)
  if (replayedAtInitiate) {
    console.error('[pay] initiate answered with an earlier send, nothing settled:', pending.sendId, replayedAtInitiate)
    if (pending.paymentRequestId) throw new RequestAlreadyPaidError(pending.paymentRequestId, pending.sendId)
    throw new Error(
      `The gateway answered with an earlier ${pending.recipientPubkey ? 'send' : 'payment'} ` +
        `(send ${pending.sendId}). Nothing was sent this time and your voucher is unchanged.`,
    )
  }

  rememberPendingSend(payer, pending)

  let status: SendStatus = initialStatus
  let polled = false
  let unreadable: unknown
  let delayMs = POLL_INTERVAL_MS
  let reads = 0
  // Once a retry is seen, the rest of the wait runs on the longer deadline: the gateway's retry
  // passes back through TOKEN_HELD on its way to DM_SENT, and the short deadline has long gone
  // by then, so reading that moment as "unknown" would stop the bundle anyway.
  let sawRetry = false
  // The whole wait is bounded in time, not only in reads: a 429 asking for longer than is left
  // ends the wait with the outcome unknown, rather than holding the screen on "Sending".
  const startedAt = Date.now()
  const waitEndsAt = startedAt + (POLL_ATTEMPTS + 1) * POLL_INTERVAL_MS
  while (!isSettledAnswer(status)) {
    // #552: a step the gateway is retrying gets the longer wait, read less often. The gateway
    // retries a failed relay publish by itself and usually delivers within its two-minute
    // sweep; stopping at 20 s is what left the 2026-11-07 bundle paid in part.
    if (GATEWAY_RETRYING.includes(String(status.status)) && !sawRetry) {
      sawRetry = true
      try {
        onRetrying?.()
      } catch {
        // The screen's concern; the send goes on regardless.
      }
    }
    if (!sawRetry && reads >= POLL_ATTEMPTS) break
    const wait = sawRetry ? Math.max(delayMs, RETRY_POLL_INTERVAL_MS) : delayMs
    if (Date.now() + wait > (sawRetry ? startedAt + RETRY_WAIT_MS : waitEndsAt)) break
    await new Promise((resolve) => setTimeout(resolve, wait))
    const read = await readStatusOrKeepLast(api, pending.sendId, status)
    if (read.unreadable !== undefined && unreadable === undefined) {
      console.warn('[pay] send status unreadable, still waiting:', pending.sendId, read.unreadable)
    }
    status = read.status
    unreadable = read.unreadable
    delayMs = nextReadDelayMs(unreadable)
    polled = true
    reads += 1
    if (isPermanentHttpError(unreadable)) break
  }

  // An idempotent `initiate` can answer with a send that is ALREADY
  // COMPLETED, and then the loop above never runs and `status` is the bare
  // `{ status }` the initiate returned. The transfer signature (#91) needs
  // `sent_voucher_id`, which only the status endpoint carries, so it is asked
  // for once, AFTER the settle and not awaited by it (`settleSend`'s
  // `transferIdLater`): a slow gateway must not hold up the local row for the
  // sake of a receipt. Only that one field is taken, and a failed read costs
  // the receipt, not the send.
  // One read, shared: the transfer signature takes `sent_voucher_id` from it, the receipt
  // (spec 049) its `send_evidence`. Memoized so the gateway is asked once.
  let fullRead: Promise<SendStatus | undefined> | undefined
  const fullStatusLater =
    !polled && status.status === 'COMPLETED'
      ? () =>
          (fullRead ??= api.getAtomicSendStatus(pending.sendId).then(
            (full) => full,
            () => undefined,
          ))
      : undefined
  const transferIdLater =
    fullStatusLater && pending.recipientPubkey && !status.sent_voucher_id
      ? () => fullStatusLater().then((full) => full?.sent_voucher_id)
      : undefined

  const wallet = getWallet()
  const noun = pending.recipientPubkey ? 'send' : 'payment'

  // Running out of polls is NOT a failure, and must not be reported as one. A
  // saga still mid-flight has a non-terminal status, which used to fall into the
  // branch below and tell the customer "Payment did not complete" — while the
  // recipient went on to receive the coupon moments later. #552: the same for a
  // send the gateway is retrying, which is mid-flight too.
  //
  // The local coupon is deliberately left untouched: we do not know the outcome,
  // and deleting a coupon for a send that may yet fail is worse than showing one
  // that may already be spent. What is NOT left is the send itself — it goes in
  // the pending ledger so `reconcilePendingSends` can finish it on the next
  // login. Before that, a saga that completed late completed only at the
  // gateway; see that function for what it cost.
  if (!isSettledAnswer(status)) {
    const cause =
      unreadable === undefined
        ? ''
        : ` We could not confirm it with the gateway (${unreadable instanceof Error ? unreadable.message : String(unreadable)}).`
    // #552: a send the gateway is retrying is said to be retrying, so the customer is not
    // left to read DM_ERROR as a failure. It is still kept in the ledger, like any unknown.
    const retrying = GATEWAY_RETRYING.includes(String(status.status))
      ? ' The gateway is retrying the delivery by itself.'
      : ''
    throw new SendOutcomeUnknownError(
      `This ${noun} is still going through at the gateway (send ${pending.sendId}, ` +
        `${status.status ?? 'no status'}). It has NOT failed and your voucher is ` +
        `unchanged here — check your history again in a moment before retrying.${retrying}${cause}`,
      pending.sendId,
    )
  }

  // cashu-mint#540: the mint's redemption cap refused this coupon (90025). Terminal, never
  // retried: the holder is told it is redeemed in full and offered a swap back to sats.
  if (status.status !== 'COMPLETED' && isVoucherFullyRedeemed(status)) {
    await markFullyRedeemed(wallet, pending)
    forgetPendingSend(payer, pending.sendId)
    throw new VoucherFullyRedeemedError(pending.voucherId, pending.tokenId, pending.merchantName)
  }

  if (status.status !== 'COMPLETED') {
    // #552: a send the gateway gave up on comes back to the sender by itself (RECLAIM_READY,
    // then RECLAIMED). The change is applied here; the returned part arrives as a DM. Forgotten
    // once applied: the gateway's return does not depend on this record, and keeping it would
    // refuse every further send to this person until it cleared.
    // Any other end (FAILED, EXPIRED, CANCELLED) held no token to give back: see #117.
    const note = isReturnedSend(status)
      ? await settleReturnedSend(api, wallet, payer, pending, status)
      : unreclaimableNote(status, pending.sendId)
    forgetPendingSend(payer, pending.sendId)
    throw new Error(
      `This ${noun} did not complete (${status.status ?? 'no status'})` +
        `${status.error_message ?? status.error ? `: ${status.error_message ?? status.error}` : ''}` +
        note,
    )
  }

  // #461: an answer that describes an earlier send settles nothing, and is not reported as sent.
  const replay = replayedSendReason(payer, pending, status)
  if (replay) {
    forgetPendingSend(payer, pending.sendId)
    console.error('[pay] gateway answered with an earlier send, nothing settled:', pending.sendId, replay)
    if (pending.paymentRequestId) throw new RequestAlreadyPaidError(pending.paymentRequestId, pending.sendId)
    throw new Error(
      `The gateway answered with an earlier ${noun} (send ${pending.sendId}). Nothing was sent ` +
        'this time and your voucher is unchanged.',
    )
  }

  // What really left (#635). Settled already elsewhere (another tab): the request, as before.
  const taken = await settleSend(api, wallet, payer, pending, status, transferIdLater, fullStatusLater)
  forgetPendingSend(payer, pending.sendId)
  notifyWalletChanged()
  return taken === false ? pending.amount : taken
}

export async function payRequest({
  request,
  merchant,
  payer,
  onProgress,
}: {
  request: NUT18VRequest
  raw: string
  merchant: Merchant
  payer: string
  /** Where the payment is, for the screen (#552). */
  onProgress?: (progress: SendProgress) => void
}): Promise<SendResult> {
  // Checked HERE and not only on the screen, because this is the one door the
  // money leaves by. PayPage reads the clock when it loads — a request that
  // lapses while the customer is deciding would walk straight past that check,
  // and the coupons would go out against a request the issuer has timed out.
  if (request.expiresAt !== undefined && request.expiresAt * 1000 < Date.now()) {
    throw new Error('This payment request has expired.')
  }

  // #461: a request this wallet has already paid is refused before anything is asked of the
  // gateway, so no coupon can be touched by a second attempt.
  if (settledAgainstRequest(payer, request.paymentId) > 0) {
    throw new RequestAlreadyPaidError(request.paymentId)
  }

  const api = await sendApi()
  const { mine, rowOf } = await spendableFrom(merchant.pubkey, payer)
  // Filtered by the request's unit, which this door did not do while it spent
  // exactly one coupon and `selectVouchers` compared amounts within it. Drawing
  // across several makes a mixed-unit wallet dangerous: 300 EUR + 200 XAF add
  // up to 500 of nothing, and the request would settle for a fraction of what
  // was asked. Requests without a unit keep the old behaviour.
  const inUnit = request.unit
    ? mine.filter((v) => (v.face_unit ?? '').toUpperCase() === request.unit!.toUpperCase())
    : mine

  await logPassedOver(payer, request)

  return deliver(
    {
      api,
      payer,
      // The merchant IS the recipient of a redemption. `paymentRequestId` below
      // is what keeps the local record a payment rather than a send.
      recipient: {
        pubkey: request.issuerId,
        name: merchant.name === merchant.pubkey ? undefined : merchant.name,
      },
      merchant,
      memo: request.description,
      rowOf,
      unit: request.unit,
      paymentRequestId: request.paymentId,
      onProgress,
    },
    inUnit,
    request.amount,
    request.unit,
  )
}

/**
 * Record in the `[pay]` log any sooner-expiring voucher this payment leaves,
 * and why (#157). The pay screen says the same in one line; the log keeps the
 * ids and raw expiries a support check needs. Never blocks a payment.
 */
async function logPassedOver(payer: string, request: NUT18VRequest): Promise<void> {
  try {
    // The pay screen's holding: live, unspent, not behind an unconfirmed send.
    const holding = toMerchants(withoutInFlight(await listVouchers(), payer)).flatMap((m) =>
      m.groups.flatMap((g) => g.vouchers),
    )
    const notes = passedOver(holding, request.amount, {
      issuer: request.issuerId,
      unit: request.unit,
    })
    for (const note of notes) {
      console.info(
        '[pay] sooner-expiring voucher passed over:',
        note.voucher.voucher_id,
        note.voucher.expires_at,
        note.reason,
        note.detail ?? '',
      )
    }
  } catch (error) {
    console.warn('[pay] could not explain voucher order', error)
  }
}

/**
 * What a send actually achieved. Returned rather than assumed, because a bundle
 * can land in pieces: see `sendVouchers`.
 */
export type SendResult = {
  /** The bundle id when several coupons were drawn, the send id when one was. */
  id: string
  /** Minor units asked for. */
  requested: number
  /** Minor units that reached the recipient. Equal to `requested` on success. */
  delivered: number
  /**
   * Minor units that really left the sender for `delivered`, as the gateway confirmed them (#635).
   * Above `delivered` by up to a sat per part where a sat is worth more than a minor unit (NGN),
   * else equal. What the done screen headlines. Absent: take `delivered`.
   */
  sent?: number
  /**
   * Minor units of a part the gateway accepted but whose outcome the wallet could not learn.
   * It may already have arrived, so it must never be offered to send again.
   */
  inFlight?: number
  parts: number
  /**
   * How many VOUCHERS those parts drew on. A part is one stored row, and one voucher can be filed
   * as several rows (`voucherCount.ts`), so this, not `parts`, is what the screen says.
   */
  vouchers?: number
  /** Why the rest did not go (or is not confirmed), when `delivered` fell short. */
  shortfall?: string
}

/** Bundle correlation for one part. All five fields or none — the gateway rejects half a set. */
type BundleTag = { bundleId: string; total: number; index: number; count: number }

/** Vouchers a send drew on, for the screen. Falls back to `parts` for a result without the count. */
export function usedVouchers(result: Pick<SendResult, 'parts' | 'vouchers'>): number {
  return result.vouchers ?? result.parts
}

/** Everything a part needs that does not change between parts. */
type SendContext = {
  api: SendApi
  payer: string
  recipient: { pubkey: string; name?: string }
  merchant: Merchant
  memo?: string
  rowOf: Map<Voucher, VoucherRow>
  /** Fallback for a coupon with no `face_unit` — the unit being spent. */
  unit?: string
  /** Set on a send to a gift link key; see `PendingSend.link`. */
  link?: GiftLinkRecord
  /**
   * Set when this is a merchant redemption. Two things hang off it: the
   * gateway gets `paymentRequestId`, and the local row is a payment rather
   * than a send. See `sendPart`.
   */
  paymentRequestId?: string
  /** See `SendProgress`. Optional; never awaited, and a throw from it is ignored. */
  onProgress?: (progress: SendProgress) => void
}

/**
 * Where a send is, for the screen (#552). A part the gateway is retrying can take minutes
 * (its DM retry sweep runs every two minutes), and a bundle waits for each part in turn, so
 * "This takes a few seconds" was not true of it and the customer had no way to know it was
 * still working.
 */
export type SendProgress = {
  /** 1-based part being sent, and how many. 1 of 1 for a single coupon. */
  part: number
  parts: number
  /** True while the gateway is retrying this part's delivery by itself. */
  retrying: boolean
  /**
   * #651: the gateway has called the send off (ABORTING). Nothing reaches the recipient and the
   * vouchers are on their way back. Final as an outcome, even though ABORTED comes later.
   */
  aborting?: boolean
}

function report(onProgress: ((p: SendProgress) => void) | undefined, progress: SendProgress): void {
  try {
    onProgress?.(progress)
  } catch {
    // The progress line is cosmetic: a screen that cannot draw it must never stop money moving.
    // Deliberately not logged, so the shared support-agent vocabulary (data/) is unchanged.
  }
}

/**
 * One draw: initiate, wait for the saga, settle the local side. Throws unless
 * the recipient has it.
 *
 * Each part is a whole send in its own right — its own row in the history, its
 * own change coupon, its own entry in the pending ledger. That is what makes a
 * bundle safe to interrupt without a journal: there is no half-applied bundle
 * state to recover, only sends that finished and sends that did not, which is
 * what `reconcilePendingSends` already knows how to sort out on the next login.
 * imani-apps needs `bundleSendJournal.js` for this because its parts share one
 * localStorage mutation; ours do not.
 */
async function sendPart(
  ctx: SendContext,
  candidates: Voucher[],
  amount: number,
  bundle: BundleTag | null,
): Promise<{ sendId: string; taken: number }> {
  // #179: a send whose answer was lost is retried on the coupon it was first drawn on, so the
  // retry's body matches the stored key and the gateway replays it rather than refusing it.
  const firstDrawnOn =
    bundle || ctx.paymentRequestId ? undefined : pendingIntentVoucher(ctx.payer, ctx.recipient.pubkey, amount, ctx.memo)
  const ordered = firstDrawnOn
    ? [...candidates.filter((c) => c.voucher_id === firstDrawnOn), ...candidates.filter((c) => c.voucher_id !== firstDrawnOn)]
    : candidates
  const { sendId, status, voucher, sourceRow } = await initiateOnFirstFree(
    ctx.api,
    ordered,
    ctx.rowOf,
    (candidate) =>
      buildSendParams(candidate, {
        amount,
        recipientPubkey: ctx.recipient.pubkey,
        memo: ctx.memo,
        paymentRequestId: ctx.paymentRequestId,
        bundle,
      }),
    // Keyed so a double-tap dedupes to one send while walking to the next
    // coupon does not collide with the key the refused one already used. The
    // bundle form is upstream's (`bundle:<id>:<part>:<attempt>`), which is what
    // the gateway's own retry handling expects to see, and it is per-part, so
    // it serves a bundled redemption as well as a bundled send.
    //
    // The window is what makes a RETRY distinguishable from a double-tap.
    // Without it the key was a pure function of (recipient, amount, voucher),
    // so re-sending the same coupon to the same person for the same amount —
    // which is exactly what a user does after a send fails — hit the gateway's
    // idempotency check and got back the OLD send. On a send that ended in
    // FAILED that is unrecoverable by construction: the reclaim endpoint
    // refuses a terminal state, so the wallet reported "could not be returned
    // automatically" and the coupon looked permanently stuck. It was not; the
    // request simply never reached a new saga.
    //
    // #179: the person-to-person key is now one random key per send INTENT, stored before the
    // request goes out (sendIntent.ts) and reused until the gateway answers. The 10-second window
    // it replaces gave a retry after a lost answer a NEW key once the window rolled over, or
    // after a reload, and the gateway sent twice. The FAILED-send case above still gets a fresh
    // key: a send the gateway answered for frees its intent, so pressing the button again is a
    // new send.
    (candidate) =>
      bundle
        ? `bundle:${bundle.bundleId}:${bundle.index}:0`
        : ctx.paymentRequestId
          ? // #461: keyed on the source TOKEN, not voucher_id. The change of a split keeps its
            // voucher_id, so the old key made a second payment from the change replay the first.
            `pay_${ctx.paymentRequestId}_${ctx.rowOf.get(candidate)?.token_id ?? candidate.voucher_id}`
          : keyForSend(
              ctx.payer,
              {
                recipientPubkey: ctx.recipient.pubkey,
                amount,
                voucherId: candidate.voucher_id,
                memo: ctx.memo,
              },
              // #389: what the pending ledger needs, so a send whose answer is lost can be settled
              // on the next start once the gateway's history shows it.
              intentPendingOf(ctx, candidate),
            ),
    (key) => forgetSendIntent(ctx.payer, key),
  )

  const taken = await awaitAndSettle(
    ctx.api,
    ctx.payer,
    {
      sendId,
      tokenId: sourceRow.token_id,
      amount,
      unit: voucher.face_unit ?? ctx.unit ?? '',
      decimals: voucher.face_decimals ?? 2,
      merchantPubkey: ctx.merchant.pubkey,
      merchantName:
        ctx.merchant.name === ctx.merchant.pubkey ? undefined : ctx.merchant.name,
      // Omitted on a redemption, and that omission is load-bearing: `settleSend`
      // reads the presence of `recipientPubkey` to decide between a 'sent' row
      // and a 'payment' row. Setting it here — the recipient of a redemption is
      // the merchant, so it would be easy to — files money paid to a shop as a
      // transfer to a friend, and puts that shop on the home deck twice.
      ...(ctx.paymentRequestId
        ? { paymentRequestId: ctx.paymentRequestId }
        : { recipientPubkey: ctx.recipient.pubkey, recipientName: ctx.recipient.name }),
      ...(ctx.link ? { link: ctx.link } : {}),
      voucherId: voucher.voucher_id,
      memo: ctx.memo,
      sourceFaceValue: voucher.face_value ?? 0,
      at: Date.now(),
      bundleId: bundle?.bundleId,
    },
    status,
    () =>
      report(ctx.onProgress, {
        part: bundle ? bundle.index + 1 : 1,
        parts: bundle ? bundle.count : 1,
        retrying: true,
      }),
  )

  return { sendId, taken }
}

/**
 * Send vouchers to another person — the customer-to-customer path.
 *
 * The same saga as `payRequest`, minus the payment request: the gateway's
 * `/api/v1/atomic-send` has always taken a plain `recipientPubkey`, and a
 * merchant redemption is only that call with a `paymentRequestId` attached. So
 * there is no second engine here, and no special case for sending TO a merchant
 * either — the difference is a line of copy on the confirmation screen.
 *
 * What DOES differ is the record: `recipientPubkey` on the pending send is what
 * makes `settleSend` write a 'sent' row instead of a 'payment' one. See
 * `buildSentTransaction` for why the issuer, not the recipient, goes in
 * `merchantId`.
 *
 * ## One coupon, or several
 *
 * One coupon is tried first and used when one will do: fewer mint splits, one
 * DM, and the path `payRequest` has already proven. Only when no single coupon
 * covers the amount does this bundle, drawing across several — which is the
 * common case for a wallet holding a handful of small coupons from one shop.
 *
 * ## Why a bundle can land in pieces
 *
 * Each part is delivered by its own saga, and a delivered part CANNOT be taken
 * back: the mint has burned its proofs and the NIP-17 DM is published. So when
 * a later part fails, the honest answer is not an exception — an error on the
 * confirmation screen reads as "nothing happened", and the customer sends
 * again, on top of money that already left. This returns what actually landed
 * and lets the screen say so.
 *
 * A first-part failure is different: nothing has moved, so it throws and the
 * wallet is exactly where it started.
 *
 * Ported from imani-apps' `bundleSendOrchestrator.send`
 * (shared/bundleSendOrchestrator.js) with its two host seams replaced rather
 * than its store: `_awaitTerminal` subscribes over SSE, which drops on this
 * stack (§11.4) and would hang every part to a five-minute timeout, so parts
 * poll through `awaitAndSettle`; and `_applyKeepToken` writes through
 * `shared/storage.js`, a second authority on the same money, so parts settle
 * through `settleSend` into `@imani/wallet-storage`. What that leaves behind is
 * upstream's journal, retryRemainder and dismissPartial — all of which exist to
 * reconstruct per-part state that this wallet already keeps per part.
 */
export async function sendVouchers({
  payer,
  recipient,
  merchant,
  unit,
  amount,
  memo,
  link,
  onProgress,
}: {
  payer: string
  /** Who gets it. `name` is stored on the row; see `buildSentTransaction`. */
  recipient: { pubkey: string; name?: string }
  /** Whose vouchers are being spent — the issuer, chosen on the picker step. */
  merchant: Merchant
  /**
   * Which of the merchant's currencies. A merchant selling in two units holds
   * two groups, and a voucher cannot be split across them — without this,
   * "5.00" typed against a EUR group could go out as 5 SAT from whichever
   * voucher happened to sort first.
   */
  unit: string
  /** Minor units, as `parseAmountToMinor` produces. */
  amount: number
  memo?: string
  /**
   * A send to a gift link key (claim links phase 4). `recipient.pubkey` must be that link's public
   * key. The rows this writes carry the link, and no ADR 0014 transfer signature is sent (Q7).
   */
  link?: GiftLinkRecord
  /** Where the send is, for the screen (#552). */
  onProgress?: (progress: SendProgress) => void
}): Promise<SendResult> {
  // Refused here and not only on the screen, for the same reason the expiry
  // check lives in `payRequest`: this is the door money leaves by. A send to
  // yourself is not a no-op — it burns the source voucher and hands back an
  // equal one, costing a round trip and a mint fee to end up where you started.
  if (recipient.pubkey.toLowerCase() === payer.toLowerCase()) {
    throw new Error('You cannot send a voucher to yourself.')
  }

  const api = await sendApi()
  const { mine, rowOf } = await spendableFrom(merchant.pubkey, payer)
  const inUnit = mine.filter(
    (v) => (v.face_unit ?? '').toUpperCase() === unit.toUpperCase(),
  )
  // A gift link carries only money anyone can hold: no licence, terminal credential or locked
  // voucher, and never the sender's own stall's coupons (spec 4.2 step 2, 3.2). Refused here as well
  // as on the picker, because this is the door money leaves by.
  if (link && issuerKey(merchant.pubkey) === issuerKey(payer)) throw new Error(OWN_STALL_COPY)
  const sendable = link ? inUnit.filter((v) => giftExclusion(v.token, v.issuer_id, payer) === null) : inUnit

  return deliver({ api, payer, recipient, merchant, memo, rowOf, unit, link, onProgress }, sendable, amount, unit)
}

/**
 * A merchant only takes back what they themselves issued.
 *
 * A coupon is a claim on ONE stall. Sending someone else's to a merchant hands
 * them something they cannot honour, cannot redeem and cannot return — the
 * customer's money simply stops. Nothing downstream catches it: the gateway's
 * atomic send takes a plain recipient pubkey and does not care who issued what.
 *
 * Two questions, one rule. A recipient who is not trading as a merchant is a
 * customer and may be sent anything; a recipient who IS gets only their own
 * coupons back.
 *
 * Sits on `deliver` rather than on either door because both of them arrive here
 * — `sendVouchers` from the Send screen, `payRequest` from a scanned request —
 * and it must run BEFORE the first `sendPart`, while nothing has moved.
 *
 * Fail-closed: a lookup that could not reach the relay refuses the send rather
 * than waving it through. The asymmetry is what decides it — a send blocked by
 * an outage is retried a minute later, while a coupon that lands on a stall that
 * cannot honour it is money the customer no longer holds and the merchant cannot
 * give back. Only the second one is unrecoverable.
 *
 * What keeps that from being a wallet that cannot send during an outage is the
 * order of the checks. Paying the issuer their own coupon — the overwhelmingly
 * common case, and the one a market stall depends on — returns above without
 * asking anything of the network at all. It is only a send to a THIRD party,
 * whose role we genuinely do not know, that waits for the relay.
 */
export async function refuseIfWrongMerchant(recipient: string, issuer: string): Promise<void> {
  if (issuerKey(recipient) === issuerKey(issuer)) return // A redemption. Always fine.

  const status = await merchantStatus(recipient)
  if (status === 'customer') return // A customer. Anything goes.

  if (status === 'unknown') {
    throw new Error(
      'Could not check who you are sending to. Connect to the network and try ' +
        'again — nothing has been sent.',
    )
  }

  throw new Error(
    'This merchant only accepts vouchers they issued themselves. Send them one ' +
      'of their own vouchers, or send this one to a friend instead.',
  )
}

/**
 * One coupon if one will do, several if not — the driver both send doors share.
 *
 * Shared deliberately, and late: `payRequest` spent a year able to draw exactly
 * one coupon, so a customer holding two €5 coupons was told they had "no
 * voucher for that amount" when a merchant asked for €7. The money was there;
 * only this loop was missing. Keeping the two doors on one driver is what stops
 * that gap reopening on whichever door gets the next change.
 *
 * `unitLabel` only shapes the refusal message. The caller has already filtered
 * `vouchers` to one unit — this cannot check that, and adding coupons of two
 * currencies is how a request settles for a fraction of what was asked.
 */
/**
 * What sending `amount` from these coupons takes from the balance, minor units, chosen the way
 * `deliverCounted` will choose (the first single coupon that will do, else the bundle plan).
 *
 * The request, unless a coupon's sat is worth more than a minor unit (NGN, KES): its part is then
 * the fewest sats worth the request, up to a sat more, and that is what leaves (see `sendFace.ts`).
 * For the confirmation screen, so the figure is said before the tap. The first candidate is the
 * estimate: a coupon the gateway refuses moves the send to the next, which is rare and which the
 * history then records exactly (`recordedAmount`). Never throws.
 */
export function debitFor(vouchers: Voucher[], amount: number): number {
  try {
    if (!Number.isSafeInteger(amount) || amount <= 0) return amount
    const take = (voucher: Voucher, part: number) => Math.max(part, sendFaceOf(voucher.token, part)?.sendFace ?? part)
    const choice = chooseSpend(vouchers, amount)
    if (choice.kind === 'single') return take(choice.candidates[0], amount)
    const plan = choice.plan
    if (plan.remaining > 0) return amount
    return plan.parts.reduce((sum, part) => sum + take(part.voucher, part.amount), 0)
  } catch {
    return amount
  }
}

/**
 * What the history records for one settled part: what left the coupon (the NGN overcharge).
 *
 * The request, unless the split took up to a sat more (`sendFace.ts`) and the gateway's answer
 * confirms it: on a partial send its `keep_face_value` is the change this wallet predicts, on a
 * full send the whole coupon went. A gateway that still reports `parent - request` disagrees with
 * the prediction, so the request is recorded as before. Never below the request, never throws.
 */
export function recordedAmount(sourceToken: string | undefined, amount: number, status: Pick<SendStatus, 'keep_token' | 'keep_face_value' | 'is_full_send'>): number {
  const predicted = sendFaceOf(sourceToken, amount)
  if (!predicted || predicted.sendFace <= amount) return amount
  const confirmed = status.keep_token
    ? !predicted.fullSend && typeof status.keep_face_value === 'number' && status.keep_face_value === predicted.keepFace
    : predicted.fullSend && status.is_full_send !== false
  return confirmed ? predicted.sendFace : amount
}

/**
 * Every send goes through here, counted by the spend gate (#335): once logout
 * has closed it (in this tab, or another tab's logout has paused this one) a
 * send is refused before anything moves, and logout waits for one already running.
 */
function deliver(ctx: SendContext, vouchers: Voucher[], amount: number, unitLabel?: string): Promise<SendResult> {
  return withSpend(() => deliverCounted(ctx, vouchers, amount, unitLabel))
}

/**
 * The vouchers a send may draw on, without card vouchers whose payment no longer backs them
 * (imani-wallet#277). A lookup that cannot be answered keeps the voucher: the gateway refuses it
 * if it must, and a send blocked by a network blip is worse than one refused with a reason.
 *
 * @throws VoucherPaymentRefundedError every voucher that could pay was refused this way
 */
export async function withoutRefundedCardVouchers(vouchers: Voucher[], amount: number): Promise<Voucher[]> {
  let refused: VoucherPaymentRefundedError | undefined
  const kept: Voucher[] = []
  for (const voucher of vouchers) {
    const state = await holderCardPaymentState(cardReferenceOfRow({ token: voucher.token }))
    if (isUnspendable(state)) {
      refused = new VoucherPaymentRefundedError(state!.status as 'refunded' | 'disputed')
      continue
    }
    if (state?.status === 'partly_refunded' && Math.min(amount, voucher.face_value ?? 0) > state.backedMinor) {
      refused = new VoucherPaymentRefundedError('partly_refunded')
      continue
    }
    kept.push(voucher)
  }
  if (kept.length === 0 && refused) throw refused
  return kept
}

async function deliverCounted(
  ctx: SendContext,
  vouchers: Voucher[],
  amount: number,
  unitLabel?: string,
): Promise<SendResult> {
  // #540 F5: a gift link's recipient is a key derived for this one link, never a stall, so the
  // merchant lookup (one relay round trip) is skipped.
  if (!ctx.link) await refuseIfWrongMerchant(ctx.recipient.pubkey, ctx.merchant.pubkey)
  // Ask the gateway about anything still pending BEFORE refusing: a send that has finished since
  // the wallet stopped waiting would otherwise block this person until the next login.
  await reconcilePendingSends(ctx.payer)
  refuseIfUnconfirmedTo(ctx)
  // imani-wallet#277: a card voucher whose payment was refunded or is disputed is not offered, and a
  // partly refunded one only for what its payment still backs. UX only: the gateway is the guard.
  vouchers = await withoutRefundedCardVouchers(vouchers, amount)

  // One coupon first: fewer mint splits, one DM, and the path that has been
  // carrying every payment on this stack since the beginning.
  // Owner report 2026-11-17: only when no usable coupon expires sooner (`chooseSpend`). Before,
  // any one coupon that covered the amount won, so smaller sooner coupons were never spent.
  const choice = chooseSpend(vouchers, amount)
  if (choice.kind === 'single') {
    report(ctx.onProgress, { part: 1, parts: 1, retrying: false })
    const { sendId, taken } = await sendPart(ctx, choice.candidates, amount, null)
    return { id: sendId, requested: amount, delivered: amount, sent: taken, parts: 1, vouchers: 1 }
  }

  let plan = choice.plan
  if (plan.remaining > 0) {
    throw new Error(
      splitObstacle(vouchers, amount) ??
        `You have no ${unitLabel ? `${unitLabel} ` : ''}voucher from this merchant ` +
          'for that amount.',
    )
  }

  // #552: one payment is at most the gateway's part cap. Over it, plan again with the largest
  // coupons first (fewer, larger parts), and refuse before anything is spent if that is still over.
  const maxParts = await bundleMaxParts(ctx.api as unknown as BundleApi)
  plan = withinPartCap(vouchers, amount, plan, maxParts)
  if (plan.parts.length > maxParts) throw new Error(tooManyPartsMessage(plan.parts.length, maxParts))

  // #552: one atomic bundle request. `null` means an older gateway without the endpoint, which
  // keeps the per-part loop below.
  const atomic = await sendBundle(ctx, plan.parts, amount)
  if (atomic) return atomic

  const bundleId = newBundleId()
  // Vouchers, not parts, for the screen: see `SendResult.vouchers`.
  const vouchersIn = (n: number) => new Set(plan.parts.slice(0, n).map((p) => p.voucher.voucher_id)).size
  let delivered = 0
  let sent = 0
  for (const [index, part] of plan.parts.entries()) {
    report(ctx.onProgress, { part: index + 1, parts: plan.parts.length, retrying: false })
    try {
      const { taken } = await sendPart(ctx, [part.voucher], part.amount, {
        bundleId,
        total: amount,
        index,
        count: plan.parts.length,
      })
      delivered += part.amount
      sent += taken
    } catch (error) {
      // Nothing has moved yet, so there is nothing to explain away.
      if (delivered === 0) throw error
      // Money has left. Stop — a part that failed at the mint will fail again,
      // and every further attempt risks delivering more than was intended. A part
      // whose outcome is unknown is reported as in flight, never as unsent (#125).
      const unknownOutcome = error instanceof SendOutcomeUnknownError
      return {
        id: bundleId,
        requested: amount,
        delivered,
        sent,
        ...(unknownOutcome ? { inFlight: part.amount } : {}),
        parts: unknownOutcome ? index + 1 : index,
        vouchers: vouchersIn(unknownOutcome ? index + 1 : index),
        shortfall: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return { id: bundleId, requested: amount, delivered, sent, parts: plan.parts.length, vouchers: vouchersIn(plan.parts.length) }
}

/* ------------------------------------------------------------------------ */
/* #552: atomic bundles                                                      */
/* ------------------------------------------------------------------------ */

/** What the gateway's bundle endpoints answer (`552-contract.md`). snake_case, as on the wire. */
export type BundleStatus = {
  bundle_id?: string
  state?: string
  part_count?: number
  total?: number
  error_code?: string | null
  error_message?: string | null
  parts?: Array<
    SendStatus & {
      part_index?: number
      send_id?: string
      reclaimed_token?: string | null
    }
  >
}

/** One part of a pending bundle: the source coupon it draws on, and what it draws. */
export interface PendingBundlePart {
  index: number
  /** Primary key of the source row. */
  tokenId: string
  voucherId?: string
  /** Minor units this part sends. */
  amount: number
  /** Source coupon's face, for the change when the gateway omits keep_face_value. */
  sourceFaceValue: number
  /** Known once the gateway has answered. */
  sendId?: string
}

/**
 * An atomic bundle whose outcome this wallet has not applied yet. Written BEFORE the request goes
 * out and dropped only on DELIVERED (every change applied) or ABORTED (every token back). A record
 * whose state is unknown is never dropped: `reconcilePendingSends` asks again at every login.
 */
export interface PendingBundle {
  bundleId: string
  at: number
  total: number
  unit: string
  decimals: number
  merchantPubkey: string
  merchantName?: string
  recipientPubkey?: string
  recipientName?: string
  paymentRequestId?: string
  memo?: string
  link?: GiftLinkRecord
  parts: PendingBundlePart[]
}

/** How long the live wait follows a bundle: the 60 s prepare deadline plus the DM retry sweep. */
export const BUNDLE_WAIT_MS = 180_000
export const BUNDLE_POLL_INTERVAL_MS = 1_000
/** #651: after the live wait, the screen keeps asking at this pace, for this long. */
export const BUNDLE_BACKGROUND_POLL_MS = 5_000
export const BUNDLE_BACKGROUND_WAIT_MS = 15 * 60 * 1000
/** A bundle the gateway still does not know this long after the request is taken as never created. */
const BUNDLE_NEVER_CREATED_MS = 10 * 60 * 1000

const BUNDLE_FINAL = ['DELIVERED', 'ABORTED']

export function loadPendingBundles(pubkey: string): PendingBundle[] {
  try {
    const raw = localStorage.getItem(pendingBundlesKey(pubkey))
    if (!raw) return []
    const parsed = JSON.parse(raw) as PendingBundle[]
    return Array.isArray(parsed)
      ? parsed.filter((b) => typeof b?.bundleId === 'string' && Array.isArray(b.parts))
      : []
  } catch {
    return []
  }
}

function savePendingBundles(pubkey: string, bundles: PendingBundle[]): void {
  if (bundles.length === 0) localStorage.removeItem(pendingBundlesKey(pubkey))
  else localStorage.setItem(pendingBundlesKey(pubkey), JSON.stringify(bundles))
}

function rememberPendingBundle(pubkey: string, bundle: PendingBundle): void {
  savePendingBundles(pubkey, [bundle, ...loadPendingBundles(pubkey).filter((b) => b.bundleId !== bundle.bundleId)])
}

function forgetPendingBundle(pubkey: string, bundleId: string): void {
  savePendingBundles(pubkey, loadPendingBundles(pubkey).filter((b) => b.bundleId !== bundleId))
}

type BundleApi = {
  initiateAtomicSendBundle?(body: Record<string, unknown>, idempotencyKey?: string | null): Promise<BundleStatus>
  getAtomicSendBundle?(bundleId: string): Promise<BundleStatus>
  getConfig?(): Promise<Record<string, unknown> | null>
  ackKeepToken(sendId: string): Promise<void>
  getAtomicSendStatus?(sendId: string): Promise<SendStatus>
  ackSendEvidence?(sendId: string): Promise<void>
}

/** The gateway's part cap. The default when the gateway does not say, or cannot be asked. */
export async function bundleMaxParts(api: Pick<BundleApi, 'getConfig'>): Promise<number> {
  try {
    const value = (await api.getConfig?.())?.atomic_send_bundle_max_parts
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : DEFAULT_BUNDLE_MAX_PARTS
  } catch {
    return DEFAULT_BUNDLE_MAX_PARTS
  }
}

/** Whether the gateway has no bundle endpoint (an older gateway): 404 or 405 on the POST. */
function bundleEndpointMissing(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  const code = (error as { code?: unknown } | null)?.code
  // A 404 that names a known error code is the endpoint answering, not the route being absent.
  return status === 405 || (status === 404 && (code === undefined || code === 'UNKNOWN_ERROR'))
}

function asPendingSend(bundle: PendingBundle, part: PendingBundlePart): PendingSend {
  return {
    sendId: part.sendId ?? `${bundle.bundleId}:${part.index}`,
    tokenId: part.tokenId,
    amount: part.amount,
    unit: bundle.unit,
    decimals: bundle.decimals,
    merchantPubkey: bundle.merchantPubkey,
    merchantName: bundle.merchantName,
    ...(bundle.paymentRequestId
      ? { paymentRequestId: bundle.paymentRequestId }
      : { recipientPubkey: bundle.recipientPubkey, recipientName: bundle.recipientName }),
    ...(bundle.link ? { link: bundle.link } : {}),
    voucherId: part.voucherId,
    memo: bundle.memo,
    bundleId: bundle.bundleId,
    sourceFaceValue: part.sourceFaceValue,
    at: bundle.at,
  }
}

function partStatusOf(status: BundleStatus, part: PendingBundlePart) {
  return status.parts?.find((p) => p.part_index === part.index) ?? status.parts?.[part.index]
}

/**
 * Apply a final bundle answer to the wallet. Returns false when the answer is not final, or a
 * part's tokens are missing from it, in which case the record must be kept.
 */
async function applyBundle(
  api: BundleApi,
  wallet: ReturnType<typeof getWallet>,
  payer: string,
  bundle: PendingBundle,
  status: BundleStatus,
): Promise<{ taken: number } | false> {
  if (status.state === 'DELIVERED') {
    let taken = 0
    for (const part of bundle.parts) {
      const answer = partStatusOf(status, part)
      if (answer?.send_id) part.sendId = answer.send_id
      // Every change is applied, or the record stays: a DELIVERED part always carries its change
      // until acked, so a missing one is an answer to ask for again, never a guess.
      if (!answer || (!answer.keep_token && answer.is_full_send !== true)) {
        if (await wallet.getVoucher(part.tokenId)) return false
        taken += part.amount
        continue
      }
      const settled = await settleSend(api, wallet, payer, asPendingSend(bundle, part), { ...answer, status: 'COMPLETED' })
      taken += settled === false ? part.amount : settled
    }
    notifyWalletChanged()
    // Spec 049: ONE payer receipt for the whole bundle. Not awaited, never throws.
    const first = bundle.parts[0]
    void captureBundleReceipt(api, {
      sendIds: bundle.parts.map((p) => partStatusOf(status, p)?.send_id ?? p.sendId).filter((x): x is string => !!x),
      partCount: bundle.parts.length,
      payeeKey: bundle.recipientPubkey ?? bundle.merchantPubkey,
      reference: bundle.paymentRequestId ?? null,
      memo: bundle.memo ?? null,
      at: bundle.at,
      txId: first ? `${bundle.recipientPubkey ? 'sent' : 'payment'}:${first.tokenId}` : undefined,
    })
    return { taken }
  }

  if (status.state === 'ABORTED') {
    // First check that every split part brought its reclaimed half, so nothing is half-applied.
    for (const part of bundle.parts) {
      const answer = partStatusOf(status, part)
      const split = !!answer?.keep_token || answer?.is_full_send === true
      if (split && !answer?.reclaimed_token && (await wallet.getVoucher(part.tokenId))) return false
    }
    for (const part of bundle.parts) {
      const answer = partStatusOf(status, part)
      if (answer?.send_id) part.sendId = answer.send_id
      const reclaimed = answer?.reclaimed_token ?? undefined
      if (!answer || !reclaimed) continue // Cancelled before its split: the source is untouched.
      const source = await wallet.getVoucher(part.tokenId)
      if (!source) continue // Already applied (another tab, or an earlier pass).
      if (answer.keep_token) {
        const keepFace = answer.keep_face_value ?? part.sourceFaceValue - part.amount
        await wallet.removeVoucher(part.tokenId)
        await writeTokenRow(wallet, source, part.tokenId, answer.keep_token, keepFace)
        await writeTokenRow(wallet, source, part.tokenId, reclaimed, part.sourceFaceValue - keepFace)
      } else {
        await replaceVoucherToken(wallet, part.tokenId, reclaimed, part.sourceFaceValue)
      }
      if (part.sendId) await api.ackKeepToken(part.sendId).catch(() => {})
    }
    notifyWalletChanged()
    return { taken: 0 }
  }
  return false
}

/** What one bundle receipt needs: the parts' send ids and what the payment was. */
interface BundleReceiptInput {
  sendIds: string[]
  partCount: number
  payeeKey: string
  reference: string | null
  memo: string | null
  /** Epoch ms the payer sent it. */
  at: number
  /** The bundle's transaction row (its first part's). */
  txId?: string
}

/**
 * Combines every part's `send_evidence` into one: each proof keeps its own mint (and keyset id),
 * so a bundle drawing on several mints or keysets is one receipt the verifier checks per mint.
 * Null when the parts disagree on the unit: no single receipt can name both.
 */
export function combineSendEvidence(list: SendEvidence[]): SendEvidence | null {
  if (list.length === 0) return null
  const unit = list[0].unit
  if (list.some((e) => e.unit !== unit)) return null
  return {
    mint: list[0].mint,
    unit,
    proofs: list.flatMap((e) => (e.proofs ?? []).map((p) => ({ ...p, mint: p.mint ?? e.mint }))),
  }
}

/**
 * Spec 049 for a DELIVERED bundle (#552): reads each part's full status, captures ONE receipt for
 * the bundle row, and acks each part's evidence only after that is durable. NEVER THROWS.
 * Returns true when nothing is left to do (captured, or the gateway no longer holds evidence).
 */
async function captureBundleReceipt(api: BundleApi, input: BundleReceiptInput): Promise<boolean> {
  try {
    if (!api.getAtomicSendStatus || input.sendIds.length === 0 || input.sendIds.length !== input.partCount) return false
    const statuses = await Promise.all(input.sendIds.map((id) => api.getAtomicSendStatus!(id)))
    const evidence = statuses.map((s) => s?.send_evidence).filter((e): e is SendEvidence => !!e)
    if (evidence.length !== statuses.length) {
      // Only a receipt for the whole payment is honest. With no part holding evidence any more
      // (acknowledged, expired, no_dleq) there is nothing to wait for.
      if (evidence.length > 0) return false
      const state = statuses.map((s) => s?.send_evidence_state).find((x) => !!x)
      if (!state) return false
      if (state === 'no_dleq') {
        const receipts = await import('./receipts')
        await receipts.captureSendEvidence({ sendEvidenceState: state, payeeKey: input.payeeKey, paidAt: Math.floor(input.at / 1000) })
      }
      return true
    }
    const combined = combineSendEvidence(evidence)
    if (!combined) return true
    const receipts = await import('./receipts')
    const outcome = await receipts.captureSendEvidence({
      sendEvidence: combined,
      sendEvidenceState: null,
      payeeKey: input.payeeKey,
      reference: input.reference,
      memo: input.memo,
      paidAt: Math.floor((input.at || Date.now()) / 1000),
      ...(input.txId ? { txId: input.txId } : {}),
      sendId: input.sendIds[0],
    })
    if (outcome !== 'captured' && outcome !== 'duplicate' && outcome !== 'no_receipt') return false
    await Promise.all(
      input.sendIds.map((id) =>
        api.ackSendEvidence?.(id).catch(() => {
          // harmless: the gateway's retention expires it
        }),
      ),
    )
    return true
  } catch (error) {
    console.warn('[pay] bundle receipt evidence not captured', (error as Error)?.name ?? 'error')
    return false
  }
}

/**
 * How long the gateway holds a send's receipt evidence: gateway-core
 * `gateway.atomic-send.send-evidence.retention`, default PT72H. Older bundles are not asked about.
 */
export const BUNDLE_RECEIPT_RETENTION_MS = 72 * 3600_000

const bundleReceiptsDoneKey = (pubkey: string) => `imani-wallet:bundle-receipts-done:${pubkey}`

/**
 * Backfill (spec 049 x #552): bundles settled before bundles captured receipts. For each recent
 * outgoing bundle row with no receipt, reads the bundle and captures its receipt while the gateway
 * still holds the evidence. Idempotent: a bundle finished once is never asked about again, and
 * the capture itself is keyed by payment id. NEVER THROWS.
 */
export async function backfillBundleReceipts(pubkey: string): Promise<number> {
  let done = 0
  try {
    let finished: Record<string, number> = {}
    try {
      finished = JSON.parse(localStorage.getItem(bundleReceiptsDoneKey(pubkey)) ?? '{}') ?? {}
    } catch {
      finished = {}
    }
    const now = Date.now()
    const since = now - BUNDLE_RECEIPT_RETENTION_MS
    const groups = new Map<string, Record<string, unknown>[]>()
    for (const raw of await listTransactions()) {
      const tx = raw as unknown as Record<string, unknown>
      const bundleId = typeof tx.bundleId === 'string' ? tx.bundleId : ''
      const id = String(tx.id ?? '')
      const at = Number(tx.timestamp ?? tx.at ?? 0)
      if (!bundleId || finished[bundleId] || tx.direction !== 'out') continue
      if (!/^(sent|payment):/.test(id) || !(at > since)) continue
      groups.set(bundleId, [...(groups.get(bundleId) ?? []), tx])
    }
    if (groups.size === 0) return 0
    const api = (await legacyApi()) as unknown as BundleApi
    if (!api?.getAtomicSendBundle || !api.getAtomicSendStatus) return 0
    const receipts = await import('./receipts')
    const markDone = (bundleId: string) => {
      finished[bundleId] = now
      for (const [k, t] of Object.entries(finished)) if (t < since) delete finished[k]
      try {
        localStorage.setItem(bundleReceiptsDoneKey(pubkey), JSON.stringify(finished))
      } catch {
        // retried next pass; the capture is idempotent
      }
    }
    for (const [bundleId, rows] of groups) {
      try {
        const ids = rows.map((r) => String(r.id)).sort()
        const has = await Promise.all(ids.map((id) => receipts.receiptForTransaction(id)))
        if (has.some((v) => !!v)) {
          markDone(bundleId)
          continue
        }
        const status = await api.getAtomicSendBundle(bundleId)
        if (status?.state !== 'DELIVERED') {
          if (status?.state === 'ABORTED') markDone(bundleId)
          continue
        }
        const parts = [...(status.parts ?? [])].sort((a, b) => Number(a.part_index ?? 0) - Number(b.part_index ?? 0))
        const first = rows[0]
        const memo = typeof first.memo === 'string' && first.memo !== 'Payment to merchant' ? first.memo : null
        const ok = await captureBundleReceipt(api, {
          sendIds: parts.map((p) => p.send_id).filter((x): x is string => !!x),
          partCount: parts.length,
          payeeKey: String(first.counterparty ?? first.merchantId ?? ''),
          reference: null,
          memo,
          at: Math.min(...rows.map((r) => Number(r.timestamp ?? r.at ?? now))),
          txId: ids[0],
        })
        if (ok) {
          markDone(bundleId)
          done += 1
        }
      } catch (error) {
        console.warn('[pay] bundle receipt backfill skipped one', (error as Error)?.name ?? 'error')
      }
    }
  } catch (error) {
    console.warn('[pay] bundle receipt backfill failed', (error as Error)?.name ?? 'error')
  }
  return done
}

/** Finish atomic bundles this wallet stopped waiting for. Never throws. */
async function reconcilePendingBundles(pubkey: string): Promise<number> {
  const bundles = loadPendingBundles(pubkey)
  if (bundles.length === 0) return 0
  let api: BundleApi
  try {
    api = (await legacyApi()) as never
  } catch {
    return 0
  }
  if (!api?.getAtomicSendBundle) return 0
  const wallet = getWallet()
  let settled = 0
  for (const bundle of bundles) {
    try {
      const status = await api.getAtomicSendBundle(bundle.bundleId)
      if (await applyBundle(api, wallet, pubkey, bundle, status)) {
        forgetPendingBundle(pubkey, bundle.bundleId)
        if (status.state === 'DELIVERED') settled += 1
        console.warn(`[pay] pending bundle ${bundle.bundleId} ended as ${status.state}`)
      }
    } catch (error) {
      // The gateway never created it: the request did not arrive. Only once it is old enough that
      // no request of ours can still be on its way.
      const notFound = (error as { status?: unknown } | null)?.status === 404
      if (notFound && Date.now() - bundle.at > BUNDLE_NEVER_CREATED_MS) {
        console.warn('[pay] bundle never reached the gateway, nothing was spent:', bundle.bundleId)
        forgetPendingBundle(pubkey, bundle.bundleId)
      } else {
        console.error('[pay] could not check pending bundle', bundle.bundleId, error)
      }
    }
  }
  return settled
}

/** The body for `POST /api/v1/atomic-send/bundles`, from the per-part params. */
function bundleBody(ctx: SendContext, bundleId: string, total: number, parts: SendPart[]): Record<string, unknown> {
  return {
    bundle_id: bundleId,
    recipient_pubkey: ctx.recipient.pubkey,
    total,
    ...(ctx.paymentRequestId ? { payment_request_id: ctx.paymentRequestId } : {}),
    ...(ctx.memo ? { memo: ctx.memo } : {}),
    parts: parts.map((part) => {
      const p = buildSendParams(part.voucher, { amount: part.amount, recipientPubkey: ctx.recipient.pubkey })
      return {
        token: p.token,
        amount: p.amount,
        face_value: p.faceValue,
        ...(p.faceUnit ? { face_unit: p.faceUnit } : {}),
        ...(p.faceDecimals != null ? { face_decimals: p.faceDecimals } : {}),
        ...(p.voucherId ? { voucher_id: p.voucherId } : {}),
        ...(p.issuerId ? { issuer_id: p.issuerId } : {}),
      }
    }),
  }
}

/**
 * Send a plan of several parts as ONE atomic bundle (#552). Either every part reaches the
 * recipient (Sent) or none does and every coupon is back (Not sent). An answer still open when
 * the wait ends is Still sending: the record stays and the next login finishes it.
 *
 * Returns null when the gateway has no bundle endpoint, so the caller can fall back to the
 * per-part loop. Nothing has been spent then.
 */
async function sendBundle(ctx: SendContext, plan: SendPart[], amount: number): Promise<SendResult | null> {
  const api = ctx.api as unknown as BundleApi
  if (!api.initiateAtomicSendBundle || !api.getAtomicSendBundle) return null

  const bundleId = newBundleId()
  const first = plan[0].voucher
  const pending: PendingBundle = {
    bundleId,
    at: Date.now(),
    total: amount,
    unit: first.face_unit ?? ctx.unit ?? '',
    decimals: first.face_decimals ?? 2,
    merchantPubkey: ctx.merchant.pubkey,
    merchantName: ctx.merchant.name === ctx.merchant.pubkey ? undefined : ctx.merchant.name,
    ...(ctx.paymentRequestId
      ? { paymentRequestId: ctx.paymentRequestId }
      : { recipientPubkey: ctx.recipient.pubkey, recipientName: ctx.recipient.name }),
    ...(ctx.memo ? { memo: ctx.memo } : {}),
    ...(ctx.link ? { link: ctx.link } : {}),
    parts: plan.map((part, index) => {
      const row = ctx.rowOf.get(part.voucher)
      if (!row) throw new Error('Lost track of the voucher being spent.')
      return {
        index,
        tokenId: row.token_id,
        voucherId: part.voucher.voucher_id,
        amount: part.amount,
        sourceFaceValue: part.voucher.face_value ?? 0,
      }
    }),
  }
  // BEFORE the request: from here on the gateway may hold these coupons.
  rememberPendingBundle(ctx.payer, pending)

  const vouchersUsed = new Set(plan.map((p) => p.voucher.voucher_id)).size
  const what = ctx.paymentRequestId ? 'payment' : 'send'
  const stillSending = (detail: string, last?: BundleStatus) =>
    new SendOutcomeUnknownError(
      last?.state === 'ABORTING'
        ? `Not sent: nothing reached the recipient. Your vouchers are on their way back (bundle ${bundleId}). ` +
          'This screen updates when they are back.'
        : `This ${what} is still sending (bundle ${bundleId}${detail}). ` +
          'It has NOT failed: it reaches the recipient in full or comes back in full. This screen ' +
          'keeps checking and updates when it is done.',
      bundleId,
      last ? keepChecking(last) : undefined,
    )

  /** Apply a final answer: the result on DELIVERED, a "Not sent" Error on ABORTED, false if not final. */
  const finish = async (status: BundleStatus): Promise<SendResult | Error | false> => {
    if (!BUNDLE_FINAL.includes(String(status.state))) return false
    const applied = await applyBundle(api, getWallet(), ctx.payer, pending, status)
    if (!applied) return false
    forgetPendingBundle(ctx.payer, bundleId)
    if (status.state === 'ABORTED') {
      const why = status.error_message ?? status.error_code
      return new Error(
        `Not sent: nothing left your wallet. Every voucher in this ${what} ` +
          `is back with you.${why ? ` (${why})` : ''}`,
      )
    }
    return { id: bundleId, requested: amount, delivered: amount, sent: applied.taken, parts: plan.length, vouchers: vouchersUsed }
  }

  /** #651: after the live wait, keep asking so the screen can update instead of going quiet. */
  const keepChecking = async (from: BundleStatus): Promise<SendResult | Error | null> => {
    const until = Date.now() + BUNDLE_BACKGROUND_WAIT_MS
    let status = from
    while (Date.now() < until) {
      try {
        const done = await finish(status)
        if (done) return done
      } catch {
        // Not applied: ask again. Not logged, so the shared data/ vocabulary is unchanged.
      }
      await new Promise((resolve) => setTimeout(resolve, BUNDLE_BACKGROUND_POLL_MS))
      try {
        status = (await api.getAtomicSendBundle!(bundleId)) ?? status
      } catch {
        // Unreadable: ask again. The record stays, so the next login finishes it regardless.
      }
    }
    return null
  }

  let status: BundleStatus
  try {
    status = await api.initiateAtomicSendBundle(bundleBody(ctx, bundleId, amount, plan), bundleId)
  } catch (error) {
    if (bundleEndpointMissing(error)) {
      forgetPendingBundle(ctx.payer, bundleId)
      return null
    }
    const code = (error as { code?: unknown } | null)?.code
    // gateway-core#221: a card voucher's payment could not be checked. A definite 503 answered
    // before anything was saved or split, so nothing left the wallet (unlike a bare 503).
    if ((error as { status?: unknown } | null)?.status === 503 && code === 'PAYMENT_STATE_UNAVAILABLE') {
      forgetPendingBundle(ctx.payer, bundleId)
      throw new Error(
        'Not sent: nothing left your wallet. We couldn’t check a voucher’s card payment right now. ' +
          'Try again in a moment.',
      )
    }
    if (gatewayAnswered(error)) {
      // Refused before anything was saved or split (contract): nothing left the wallet.
      forgetPendingBundle(ctx.payer, bundleId)
      if (code === 'request_already_paid') throw new RequestAlreadyPaidError(ctx.paymentRequestId)
      // gateway-core#221: a part's card voucher was refunded or disputed, refused up front.
      const refused = refusalOf(error)
      if (refused) {
        throw new Error(`Not sent: nothing left your wallet. ${refundedReason(refused.status)}`)
      }
      if (code === 'TOO_MANY_PARTS') {
        const max = (error as { data?: { max_parts?: unknown } }).data?.max_parts
        throw new Error(tooManyPartsMessage(plan.length, typeof max === 'number' ? max : plan.length - 1))
      }
      throw error
    }
    // No answer: the bundle may exist. Read it below; the record stays either way.
    status = {}
  }

  const startedAt = Date.now()
  let lastReported = ''
  while (!BUNDLE_FINAL.includes(String(status.state))) {
    const done = (status.parts ?? []).filter((p) => p.status === 'COMPLETED').length
    const retrying = (status.parts ?? []).some((p) => GATEWAY_RETRYING.includes(String(p.status)) || p.status === 'MANUAL_ATTENTION')
    // #651: ABORTING is the outcome (not sent), said the moment it is known, not when ABORTED lands.
    const aborting = status.state === 'ABORTING'
    const key = aborting ? 'aborting' : String(done)
    if (key !== lastReported) {
      lastReported = key
      report(ctx.onProgress, { part: Math.min(done + 1, plan.length), parts: plan.length, retrying, ...(aborting ? { aborting } : {}) })
    }
    if (Date.now() + BUNDLE_POLL_INTERVAL_MS > startedAt + BUNDLE_WAIT_MS) {
      throw stillSending(status.state ? `, ${status.state}` : '', status)
    }
    await new Promise((resolve) => setTimeout(resolve, BUNDLE_POLL_INTERVAL_MS))
    try {
      status = (await api.getAtomicSendBundle(bundleId)) ?? status
    } catch (error) {
      // An unreadable answer says nothing about the bundle. Keep waiting, keep the record.
      if (isPermanentHttpError(error) && (error as { status?: unknown }).status !== 404) {
        throw stillSending('')
      }
    }
  }

  const done = await finish(status)
  if (!done) throw stillSending(`, ${status.state}`, status)
  if (done instanceof Error) throw done
  return done
}
