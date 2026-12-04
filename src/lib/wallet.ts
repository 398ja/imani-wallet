import { WalletStorage } from '@imani/wallet-storage'
import type { VoucherRow, TransactionRow } from '@imani/wallet-storage'

import { burnIfSelfIssued } from './burn'
import { mayFileAttestation } from './cashAttestation'
import { recheckCashbackRow } from './cashbackValidation'
import { migrateStoredExpiries, normaliseExpiry } from './expiryStorage'
import { sealGates, unsealGatesForTests } from './receiveGate'
import { toTransaction, type WalletTransaction } from './transactions'
import { publishTx } from './txRecords'
import { publishVoucher, tombstoneVoucher } from './voucherRecords'

/**
 * The wallet's IndexedDB store — vouchers and transactions.
 *
 * WalletStorage is the source of truth, not TanStack Query. Query caches gateway
 * REST reads only; IDB, relay subscriptions and coordinator state stay outside
 * it. Blurring that boundary is how a React layer starts duplicating coordinator
 * responsibilities, which is what reintroduced duplicate transactions and double
 * redemptions in the vanilla app.
 */
let storage: WalletStorage | undefined
let opening: Promise<WalletStorage> | undefined
/** Whose store `storage` is. The DB is user-scoped; this guards the handle. */
let currentUserId: string | undefined

/**
 * Why the wallet is not open, for the waiting screen (#352).
 *
 * - `opening`: the open is under way.
 * - `blocked`: another tab holds the store at an older version; the open carries
 *   on by itself once that tab closes.
 * - `released`: another tab asked for the store (a logout's delete, or a newer
 *   version of the wallet) and this tab let go of it. Reloading is the only
 *   honest way on: the data this tab was showing may be gone.
 */
export type WalletOpenStatus = 'opening' | 'blocked' | 'released'

let status: WalletOpenStatus = 'opening'
const statusListeners = new Set<(s: WalletOpenStatus) => void>()

function setStatus(next: WalletOpenStatus): void {
  status = next
  for (const listener of [...statusListeners]) listener(next)
}

export function walletOpenStatus(): WalletOpenStatus {
  return status
}

export function onWalletOpenStatus(listener: (s: WalletOpenStatus) => void): () => void {
  statusListeners.add(listener)
  return () => statusListeners.delete(listener)
}

/**
 * What to do before this tab lets go of the store for another tab: stop the
 * writers and let a write already in flight land. Set by the app (App.tsx) so
 * this module does not import the pollers, which import it.
 */
let beforeRelease: (() => Promise<void>) | undefined

export function setBeforeWalletRelease(fn: (() => Promise<void>) | undefined): void {
  beforeRelease = fn
}

/**
 * Open (or reuse) the store for one user.
 *
 * The identity check is the point. This used to be `if (storage) return storage`,
 * ignoring `userId` — so after an in-session account switch the second user got
 * the FIRST user's handle and read their coupons out of a DB named for someone
 * else. `AuthedApp`'s effect is keyed on `[pubkey]` and NapProvider is wired
 * with `identityChange`, so the switch really does re-run this.
 */
export function openWallet(userId: string): Promise<WalletStorage> {
  if (status === 'released') return Promise.reject(releasedError())
  if (storage && currentUserId === userId) return Promise.resolve(storage)
  if (opening && currentUserId === userId) return opening
  return startOpen(userId)
}

/**
 * Once this tab has let go of the store for another tab, it never opens it
 * again (review of #353). The other tab is deleting or upgrading it: a fresh
 * open here would queue behind that, then come up on an EMPTY store and put the
 * app back on screen with its receiving stopped. Only a reload starts over.
 */
function releasedError(): Error {
  return new Error('This wallet changed in another tab. Reload to see it as it is now.')
}

/** Tests only: a fresh document, as a reload gives the app. */
export function resetReleaseForTests(): void {
  status = 'opening'
  unsealGatesForTests()
}

/**
 * Start the open again, for the waiting screen's Try again (#352).
 *
 * An IndexedDB open cannot be cancelled, so the stuck one is abandoned rather
 * than stopped: if it ever completes it closes itself instead of installing a
 * second handle. Returns the already-open store when there is one.
 */
export function retryOpenWallet(userId: string): Promise<WalletStorage> {
  if (status === 'released') return Promise.reject(releasedError())
  if (storage && currentUserId === userId) return Promise.resolve(storage)
  return startOpen(userId)
}

/** Bumped by every open, so a slower, abandoned open can tell it lost. */
let generation = 0

function startOpen(userId: string): Promise<WalletStorage> {
  const mine = ++generation
  const current = () => generation === mine && currentUserId === userId

  // Close the previous user's DB rather than leaving it open behind the new
  // handle: it holds an IndexedDB connection and a BroadcastChannel, and a live
  // channel would keep fanning the old user's writes into this session's
  // listeners.
  const previous = storage
  if (previous) void previous.close().catch(() => undefined)

  storage = undefined
  raw = undefined
  currentUserId = userId
  // WalletStorage composes the user-scoped DB name itself (imani-wallet-{userId}).
  // `normaliseVoucher` keeps `expires_at` in one stored format at every writer (#157).
  setStatus('opening')
  const ws: WalletStorage = new WalletStorage({
    userId,
    normaliseVoucher: normaliseExpiry,
    // A tab still on an older version holds the store open. The open resumes by
    // itself when that tab closes; until then the user is told why (#352).
    onBlocked: () => {
      if (current()) setStatus('blocked')
    },
    // Another tab is deleting (logout) or upgrading the store. Hold on to it
    // just long enough to stop our writers, then let go: a tab that ignored
    // this kept every later login of the same account on "Opening wallet…"
    // until it was closed (#352). WalletStorage closes the handle after this.
    onVersionChange: async () => {
      if (!current()) return
      // First, and for good: nothing receives or spends into a store that is
      // going, and no resume from a logout elsewhere may reopen the gates.
      sealGates()
      await (beforeRelease?.() ?? Promise.resolve()).catch(() => undefined)
      if (!current()) return
      storage = undefined
      opening = undefined
      raw = undefined
      currentUserId = undefined
      setStatus('released')
    },
  })
  const rawWriters = backUpWrites(ws)
  // A delete of this store that another tab was holding up: the open below waits
  // behind it silently. Say so after a moment, rather than at the time limit.
  if (deletePending(userId)) {
    setTimeout(() => {
      if (current() && storage !== ws) setStatus('blocked')
    }, PENDING_DELETE_GRACE_MS)
  }
  opening = ws
    .init()
    // Repair rows stored before the format was enforced, before anything reads
    // them. Idempotent and safe across tabs (see expiryStorage.ts). A failure is
    // logged and the wallet still opens: the readers parse every legacy format.
    .then(() =>
      migrateStoredExpiries(ws).catch((error) =>
        console.warn('[expiry] stored expiry repair failed; will retry on next open', error),
      ),
    )
    .then(() => {
      // Guard against an interleaved switch: a slower init for an identity we have
      // since moved on from must not install itself over the newer one. Nor may an
      // open abandoned by Try again: it closes, and the newer one is the handle.
      if (current()) {
        storage = ws
        raw = rawWriters
        clearDeletePending(userId)
        if (status === 'blocked') setStatus('opening')
      } else if (currentUserId === userId) {
        void ws.close().catch(() => undefined)
        return opening ?? ws
      }
      return ws
    })
  return opening
}

/**
 * Mirror every write to the relay as it happens — transaction rows to
 * `txRecords`, coupons to `voucherRecords`.
 *
 * The hook belongs on the storage instance rather than at the call sites
 * because the call sites are not all ours. A coupon arriving over DM is written
 * by imani-apps' `tokenRedemption.js` through
 * `walletStorageIntegration.atomicallyWrite`, which is handed THIS instance
 * (`legacyBridge.ts:220`) — that path is exactly how redemptions came to exist
 * only on the device that received them, and no edit to `dmPoll.ts` would have
 * covered it. Patching the writers here catches that, `issue.ts`, `pay.ts` and
 * `dmPoll.ts` together, and anything added later.
 *
 * Every removal is tombstoned, not silently dropped: a coupon that is gone from
 * the device but still on the relay would come back as money whose proofs are
 * burnt.
 *
 * Fire-and-forget on purpose: a relay round-trip must not sit inside the write
 * `pay.ts` awaits before acking the keep token, or inside the redemption write.
 * A publish lost to a closing tab costs one record until the next login, when
 * `backfillTx` / `backfillVouchers` find it missing and publish it.
 *
 * Returns the unwrapped writers for the restore paths.
 */
interface RawWriters {
  addTransaction(row: TransactionRow): Promise<TransactionRow>
  saveVoucher(row: VoucherRow): Promise<VoucherRow>
}

/**
 * How many coupon writes this tab has made (review of #326).
 *
 * Logout's race check: it confirms every held coupon is backed up, stops the
 * writers, and then needs to know whether anything changed IN BETWEEN. A
 * fingerprint of the rows catches content changes; this catches a write that
 * landed and was undone, and is cheap to compare.
 */
let voucherWrites = 0

export function voucherWriteCount(): number {
  return voucherWrites
}

/** Exported for tests: `openWallet` needs IndexedDB, this needs only a double. */
export function backUpWrites(ws: WalletStorage): RawWriters {
  const rawAdd = ws.addTransaction.bind(ws)
  const rawAtomic = ws.atomicallyWrite.bind(ws)
  const rawSave = ws.saveVoucher.bind(ws)
  const rawRemove = ws.removeVoucher.bind(ws)
  const rawRemoveMany = ws.removeVouchers.bind(ws)
  const rawReplaceAll = ws.clearAndReplaceAllVouchers.bind(ws)

  ws.addTransaction = async (row: TransactionRow) => {
    const merged = await rawAdd(row)
    void publishTx(merged)
    return merged
  }

  ws.atomicallyWrite = async (input: Parameters<WalletStorage['atomicallyWrite']>[0]) => {
    await rawAtomic(input)
    if ((input.vouchers ?? []).length > 0) voucherWrites++
    for (const row of input.transactions ?? []) void publishTx(row)
    // Transaction rows can go straight back out — they carry their own `id`.
    // Voucher rows cannot, hence `mirrorWritten`. See its doc comment.
    void mirrorWritten(ws, input.vouchers ?? [])
  }

  ws.saveVoucher = async (row: VoucherRow) => {
    // The MERGED row, not the argument: the store derives `token_id` from the
    // token and fills `created_at`/`updated_at`. Publishing the argument would
    // back up a coupon with no primary key, and `d` is that key.
    const saved = await rawSave(row)
    voucherWrites++
    void publishVoucher(saved)
    void burnIfSelfIssued(saved, currentUserId ?? '')
    return saved
  }

  ws.removeVoucher = async (tokenId: string) => {
    const removed = await rawRemove(tokenId)
    voucherWrites++
    if (removed) void tombstoneVoucher(tokenId)
    return removed
  }

  ws.removeVouchers = async (tokenIds: string[]) => {
    const count = await rawRemoveMany(tokenIds)
    voucherWrites++
    for (const tokenId of tokenIds) void tombstoneVoucher(tokenId)
    return count
  }

  ws.clearAndReplaceAllVouchers = async (rows: VoucherRow[]) => {
    // Read what is about to be discarded BEFORE discarding it — anything not in
    // the replacement set is a removal and needs its tombstone.
    const before = await ws.getAllVouchers()
    await rawReplaceAll(rows)
    voucherWrites++
    const kept = new Set(rows.map((row) => row.token_id))
    for (const row of before) {
      if (row.token_id && !kept.has(row.token_id)) void tombstoneVoucher(row.token_id)
    }
    void mirrorWritten(ws, rows)
  }

  return { addTransaction: rawAdd, saveVoucher: rawSave }
}

/**
 * Back up the coupons the store actually WROTE, not the rows it was handed.
 *
 * `token_id` is the `d` tag of a coupon's backup event — its identity — and it
 * is derived from the token by the store, INSIDE `atomicallyWrite`, onto a copy
 * (`WalletStorage.ts:537` spreads into a new row). The caller's own objects
 * never gain it. `buildVoucher` in `shared/tokenRedemption.js` does not set one,
 * so every coupon arriving over DM reached `publishVoucher` with `token_id`
 * undefined and was dropped by its own `if (!row.token_id) return` guard.
 *
 * That is why staging carried a kind-7376 `received:…` history event for coupons
 * it had no kind-7375 for: transaction rows come with an `id` of their own,
 * coupons do not. Nothing looked wrong until a logout, because `backfillVouchers`
 * publishes whatever IndexedDB holds at the NEXT login — and logout wipes
 * IndexedDB first, so the coupons went with it.
 *
 * Matched back by token: `token_id` is a hash of the token, so one row per token.
 * The re-read is what `saveVoucher`'s wrapper gets for free by publishing the
 * merged row it is handed back.
 */
async function mirrorWritten(ws: WalletStorage, written: VoucherRow[]): Promise<void> {
  const tokens = new Set(written.map((row) => row.token).filter(Boolean))
  if (tokens.size === 0) return
  for (const row of await ws.getAllVouchers()) {
    if (!row.token || !tokens.has(row.token)) continue
    void publishVoucher(row)
    // The same re-read serves the burn: a coupon coming back to the merchant
    // who issued it arrives on THIS path — imani-apps' TokenRedemption writes
    // through `atomicallyWrite`, never through `saveVoucher` — so a hook on the
    // DM poller alone would miss every redemption. See burn.ts.
    void burnIfSelfIssued(row, currentUserId ?? '')
  }
}

let raw: RawWriters | undefined

/**
 * Write a row WITHOUT mirroring it back to the relay.
 *
 * For rows that came FROM the relay. Going through the wrapped writer would
 * make every login republish everything it had just read.
 */
export async function addRestoredTransaction(row: TransactionRow): Promise<TransactionRow> {
  if (!raw) throw new Error('Wallet not opened yet — call openWallet(userId) first.')
  return raw.addTransaction(row)
}

/** The coupon counterpart of `addRestoredTransaction`. Same reason. */
export async function addRestoredVoucher(row: VoucherRow): Promise<VoucherRow> {
  if (!raw) throw new Error('Wallet not opened yet — call openWallet(userId) first.')
  voucherWrites++
  return raw.saveVoucher(row)
}

export function getWallet(): WalletStorage {
  if (!storage) throw new Error('Wallet not opened yet — call openWallet(userId) first.')
  return storage
}

/**
 * Whether there is a store to read at all.
 *
 * For screens a visitor can reach WITHOUT a wallet — the public stall profile
 * and the claim landing page. They have a relationship half and a public half,
 * and only the first needs a store; asking first is how the second still
 * renders. Catching the throw from `getWallet` would work and would also
 * swallow a genuine storage failure, which is a different thing that must stay
 * loud.
 */
export function walletIsOpen(): boolean {
  return storage !== null && storage !== undefined
}

/**
 * Close and DELETE one user's store. Used by logout.
 *
 * The database has to be closed first or `deleteDatabase` blocks indefinitely on
 * the open connection — it does not reject, it simply never fires, so the logout
 * would hang with the key already gone. The module-level handle is cleared too,
 * so a later `getWallet()` throws its honest "not opened" rather than handing
 * back a handle to a database that no longer exists.
 *
 * Resolves even when the delete is blocked by another tab holding the same DB
 * open: logout must not stall on a window the user has forgotten about, and the
 * key is destroyed regardless, which is the part that protects them.
 */
export async function wipeWallet(userId: string): Promise<void> {
  const open = storage
  storage = undefined
  opening = undefined
  generation++
  currentUserId = undefined
  raw = undefined
  if (open) await open.close().catch(() => undefined)

  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(`imani-wallet-${userId}`)
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
    // Another tab still has it open. Nothing useful to do from here, and the
    // delete completes once that tab lets go.
    //
    // Remembered, though (#352): until it completes, the next open of this
    // account's store queues behind it and fires no event of its own, so the
    // waiting screen could not otherwise tell "another tab is in the way" from
    // a slow disk. A tab still on 0.33.0 never lets go by itself.
    request.onblocked = () => {
      markDeletePending(userId)
      resolve()
    }
  })
}

const DELETE_PENDING_KEY = 'imani-wallet:delete-pending'
/** How soon a queued open is called blocked when a delete is known to be pending. */
export const PENDING_DELETE_GRACE_MS = 1500

function markDeletePending(userId: string): void {
  try {
    localStorage.setItem(DELETE_PENDING_KEY, userId)
  } catch {
    // Storage denied: the waiting screen's time limit still covers it.
  }
}

function deletePending(userId: string): boolean {
  try {
    return localStorage.getItem(DELETE_PENDING_KEY) === userId
  } catch {
    return false
  }
}

function clearDeletePending(userId: string): void {
  try {
    // Only this account's: another account's delete may still be held up.
    if (localStorage.getItem(DELETE_PENDING_KEY) === userId) localStorage.removeItem(DELETE_PENDING_KEY)
  } catch {
    /* nothing stored */
  }
}

/**
 * Subscribe to "the wallet's contents changed", from any tab including this one.
 *
 * `WalletStorage.onChange` alone is not enough. Its `postEvent` publishes to a
 * BroadcastChannel, and local listeners are fanned out only when that channel
 * DELIVERS — but BroadcastChannel never echoes to the context that posted. So a
 * write made by this tab (a coupon arriving over DM and being redeemed right
 * here) notifies every other tab and not the one that needs to re-render. The
 * symptom is a coupon that is correct in IndexedDB and absent from the screen
 * until a manual reload, which reads as a receive bug rather than a
 * notification one.
 *
 * Local writers call `notifyWalletChanged()`; cross-tab writes still arrive via
 * onChange. Screens subscribe here and get both.
 */
const localListeners = new Set<() => void>()

export function onWalletChanged(listener: () => void): () => void {
  localListeners.add(listener)
  const unsubscribeChannel = getWallet().onChange(listener)
  return () => {
    localListeners.delete(listener)
    unsubscribeChannel()
  }
}

/** Announce a write made by this tab. */
export function notifyWalletChanged(): void {
  for (const listener of localListeners) listener()
}

export async function listVouchers(): Promise<VoucherRow[]> {
  return getWallet().getAllVouchers()
}

/** One coupon by its content-derived primary key. Null once it has been spent. */
export async function getVoucherRow(tokenId: string): Promise<VoucherRow | null> {
  return (await getWallet().getVoucher(tokenId)) ?? null
}

/** One transaction by id. */
export async function getTransactionRow(id: string): Promise<TransactionRow | null> {
  return (await getWallet().getTransaction(id)) ?? null
}

/**
 * Re-check a cashback row saved before #156 and record what it found.
 * Never throws; see `recheckCashbackRow`.
 */
export async function recheckCashbackRowOnOpen(id: string): Promise<void> {
  if (!walletIsOpen()) return
  const wrote = await recheckCashbackRow(id, {
    getTransaction: async (txId) =>
      ((await getWallet().getTransaction(txId)) as unknown as Record<string, unknown>) ?? null,
    getVoucher: async (tokenId) => (await getWallet().getVoucher(tokenId)) ?? null,
    updateTransaction: (txId, patch) =>
      getWallet().updateTransaction(txId, patch as unknown as Partial<TransactionRow>),
  })
  if (wrote) notifyWalletChanged()
}

/**
 * Stamp a row with the receipt of the attestation published for it (DEV-246).
 *
 * A write-back rather than a field set at redemption time, because the receipt
 * cannot exist yet when the row is written: `attestRedemption` runs AFTER the
 * proofs are burnt and the row is saved, deliberately, so that a relay failure
 * can never turn a completed redemption into a reported error. The event id and
 * date only come into being once a relay has taken the record.
 *
 * `updateTransaction` merges a patch, so this touches nothing else on the row.
 * It returns null for an id that is not there, which is not an error: the sweep
 * reads a snapshot, and a row can be gone by the time its receipt is written.
 *
 * Never throws. The redemption is complete and the money has moved; failing to
 * record where it was published must not surface as a failed redemption.
 */
/**
 * Files the customer's cash attestation onto the `issued` row it belongs to.
 *
 * A write-back for the same reason `recordAttestationReceipt` is one: the
 * attestation cannot exist when the row is written. It is signed on the
 * CUSTOMER's device at the moment they redeem, which is minutes or days after
 * the merchant filed the sale, and it arrives through the receipt drain.
 *
 * Keyed on `issued:<voucherId>`, which `buildIssueTransaction` uses as the row
 * id, so one receipt lands on exactly one sale.
 *
 * ## Verified BEFORE it is stored, and that is the whole point
 *
 * This value arrives from a COUNTERPARTY over the network. An earlier version
 * stored it unchecked, which was a real hole rather than a tidiness problem:
 * anyone who learned a voucher id could post a receipt carrying a garbage
 * signature, it would land on the merchant's row, and — because the first
 * write wins — the genuine attestation from the real customer would then be
 * REFUSED. A merchant could be permanently denied evidence for their own sale
 * by a stranger.
 *
 * So it is checked against the row's own warrant first. An attestation that
 * does not verify is dropped and logged; nothing is written, so the real one
 * can still arrive.
 *
 * **Refuses to overwrite a valid one.** A second receipt for the same coupon
 * is a redelivery, and replacing a verified attestation with another would
 * reopen the same substitution by a different route.
 *
 * Never throws. The coupon is redeemed and the money has moved.
 */
export async function recordCashAttestation(
  voucherId: string,
  attestation: string,
): Promise<'filed' | 'no-row' | 'refused' | 'error'> {
  try {
    const id = 'issued:' + voucherId
    const existing = await getWallet().getTransaction(id)

    // No such sale on this device. Not an error: the coupon may have been
    // issued on another terminal, or this may be a customer's wallet with no
    // issuance history at all. Or, for a CARD sale, the purchase issuer's sale record has not
    // been filed here YET: the caller keeps the attestation and retries (`pendingAttestations`).
    if (!existing) return 'no-row'

    const decision = mayFileAttestation(
      existing as unknown as {
        cashAttestation?: string
        issuanceWarrant?: string
        merchantId?: string
      },
      attestation,
    )

    if (!decision.file) {
      console.warn('[wallet] not filing a cash attestation for', voucherId, decision.reason)
      return 'refused'
    }

    await getWallet().updateTransaction(id, {
      cashAttestation: attestation,
    } as unknown as Partial<TransactionRow>)
    notifyWalletChanged()
    return 'filed'
  } catch (error) {
    console.error('[wallet] cash attestation not recorded', error)
    return 'error'
  }
}

export async function recordAttestationReceipt(
  id: string,
  receipt: { nullifier: string; eventId: string; at: number },
): Promise<void> {
  try {
    await getWallet().updateTransaction(id, {
      attestationNullifier: receipt.nullifier,
      attestationEventId: receipt.eventId,
      attestationAt: receipt.at,
    } as unknown as Partial<TransactionRow>)
    // The detail screen may be open on this very row. Without this the receipt
    // appears only on the next navigation — see notifyWalletChanged: a write
    // made by this tab is not echoed back to it by BroadcastChannel.
    notifyWalletChanged()
  } catch (error) {
    console.error('[wallet] attestation receipt not recorded', error)
  }
}

/**
 * Stamp a cashback row with the redemption status the gateway just reported.
 *
 * Terminal statuses only — see `useCashbackStatus`. Through `updateTransaction`
 * rather than `addTransaction` so a row that has since been deleted is not
 * resurrected by a status read, matching `recordAttestationReceipt`.
 *
 * Never throws. This is a cache of something the gateway will answer again on
 * the next visit; failing to save it must not surface anywhere.
 */
export async function recordCashbackStatus(
  id: string,
  reading: { status: string; claimedAt?: number },
): Promise<boolean> {
  try {
    await getWallet().updateTransaction(id, {
      cashbackStatus: reading.status,
      ...(reading.claimedAt === undefined ? {} : { claimedAt: reading.claimedAt }),
    } as unknown as Partial<TransactionRow>)
    // The detail screen is open on this very row — see recordAttestationReceipt.
    notifyWalletChanged()
    return true
  } catch (error) {
    console.error('[wallet] cashback status not recorded', error)
    // Said, not thrown: a caller dating "last checked" must not count an answer it lost.
    return false
  }
}

/**
 * The same write-back, for a caller that knows the nullifier but not the row id.
 *
 * dmPoll is that caller. Its row id is `received:<tokenId>` where `tokenId` is
 * the fingerprint of the token AFTER the mint swap — a value the redemption
 * path computes internally and does not hand back. Reconstructing it here would
 * duplicate the legacy writer's id convention in a second place, which is
 * exactly the class of assumption that made `transactionsWith` match nothing.
 *
 * The nullifier is a sounder key anyway: `withCorrelation` stamped it onto the
 * row during the very redemption being attested, and it is unique per token.
 *
 * A linear scan, deliberately — there is no index on this field, the store is
 * small, and this runs once per redemption well off the hot path.
 */
export async function recordReceiptByNullifier(receipt: {
  nullifier: string
  eventId: string
  at: number
}): Promise<void> {
  try {
    const rows = await listTransactions()
    const match = rows.find(
      (row) =>
        (row as unknown as Record<string, unknown>).attestationNullifier === receipt.nullifier,
    )
    // No row is not an error. The stamp rides `withCorrelation`, and a
    // redemption written by some path that does not carry it has nowhere to
    // put the receipt; the sweep will not find it either, which is honest.
    if (!match?.id) return
    await recordAttestationReceipt(match.id, receipt)
  } catch (error) {
    console.error('[wallet] attestation receipt not matched to a row', error)
  }
}

/**
 * File the sender's signature over a transfer (#91) on the received row it
 * belongs to, found by `transferId` (sha256 of the RECEIVED token, stamped
 * during the redemption by `withCorrelation`, for the reason
 * `recordReceiptByNullifier` gives).
 *
 * The payload is what lets this wallet later find, open and disclose the
 * kind-7378 receipt it published, and after the publish there is no other copy
 * on the device. So the row is also re-published to the relay backup (sealed
 * to self): `updateTransaction` bypasses the backup hook, and `backfillTx`
 * only publishes ids the relay has never seen.
 *
 * First writer wins, and it never throws.
 */
export async function recordTransferSignature(
  transferId: string,
  payload: string,
  { backUp = true }: { backUp?: boolean } = {},
): Promise<void> {
  try {
    const rows = await listTransactions()
    const match = rows.find(
      (row) => (row as unknown as Record<string, unknown>).transferId === transferId,
    )
    if (!match?.id) return
    if ((match as unknown as Record<string, unknown>).transferSignature) return
    const merged = await getWallet().updateTransaction(match.id, {
      transferSignature: payload,
    } as unknown as Partial<TransactionRow>)
    // `backUp: false` is the receipt queue, which re-publishes the row later
    // through `backUpTransferSignature`, on a random delay, so the relay does
    // not see a larger kind-7376 appear the moment a signature pairs.
    if (merged && backUp) void publishTx(merged)
    notifyWalletChanged()
  } catch (error) {
    console.error('[wallet] transfer signature not recorded', error)
  }
}

/**
 * Re-publish the backup of the row carrying `transferId`'s signature. Never
 * throws. The delayed half of `recordTransferSignature(..., { backUp: false })`.
 */
export async function backUpTransferSignature(transferId: string): Promise<void> {
  try {
    const rows = await listTransactions()
    const match = rows.find((row) => {
      const r = row as unknown as Record<string, unknown>
      return r.transferId === transferId && typeof r.transferSignature === 'string'
    })
    if (match) await publishTx(match)
  } catch (error) {
    console.error('[wallet] transfer signature not backed up', error)
  }
}

export async function listTransactions(): Promise<TransactionRow[]> {
  return getWallet().getAllTransactions()
}

/**
 * Transactions with one merchant, newest first.
 *
 * Field names follow the WRITER, which is tokenRedemption's
 * `_buildReceiveTransactionRow`: it emits `merchantId` / `counterparty` /
 * `timestamp`, not `issuer_id` / `created_at`. Guessing the snake_case
 * spellings here matched nothing, and an empty list is indistinguishable from
 * "no transactions yet" — the screen said "Nothing yet." over a store that had
 * the row. Other spellings stay accepted for rows written by other paths.
 */
export async function transactionsWith(pubkey: string): Promise<WalletTransaction[]> {
  const target = pubkey.toLowerCase()
  const all = await listTransactions()
  return all
    .map(toTransaction)
    .filter((tx) => (tx.merchantId ?? tx.counterparty ?? '').toLowerCase() === target)
    .sort((a, b) => b.at - a.at)
}
