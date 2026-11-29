/**
 * One merchant's whole ledger, read for an audit.
 *
 * `/api/v1/audit/ledger/{id}` used to filter the shared stream snapshot, which is
 * one relay query capped at `AUDIT_FETCH_LIMIT` across EVERY merchant. A busy
 * deployment fills that page with other stalls, so the ledger being audited came
 * back short with nothing saying so. An audit that is silently incomplete is
 * worse than none: absence reads as "did not publish".
 *
 * So this reads by author, pages until the relay has nothing older, and says
 * plainly when it stopped early. It then asks the relay who ELSE claimed the
 * nullifiers this ledger published, because a token credited by two different
 * stalls is the conflict a per-merchant view would otherwise never see
 * (`findDuplicates` groups across ledgers for exactly that reason).
 *
 * The logic stays in `src/lib/audit.ts`. This module only decides what to fetch
 * and how to label what came back, and takes the query function as a parameter
 * so it is tested without a relay.
 */
import type { Event, Filter } from 'nostr-tools'

import { ATTESTATION_KIND } from '../../src/lib/attestationKind'
import {
  findDuplicates,
  readAttestations,
  summarise,
  tallyDefects,
  type AttestationDefect,
  type AuditedAttestation,
} from '../../src/lib/audit'

export type Query = (filter: Filter) => Promise<Event[]>

/** Room for the claim itself, a republication and a few rivals per token. */
const CLAIMS_PER_NULLIFIER = 4
/**
 * The smallest per-filter cap a common relay applies (strfry's default
 * `maxFilterLimit`). A claims query that returns this many may have been cut.
 */
const RELAY_PAGE_FLOOR = 500
/** Signatures verified between yields to the event loop. */
const VERIFY_SLICE = 250

/**
 * `readAttestations`, yielding between slices.
 *
 * Verifying a signature costs around a millisecond, so a 20,000-event ledger is
 * many seconds of work. Done in one go it would stall every other request on
 * this single-threaded, public service for that long. Same verdicts, same order.
 */
export async function readInSlices(events: Event[]): Promise<ReturnType<typeof readAttestations>> {
  const accepted: ReturnType<typeof readAttestations>['accepted'] = []
  const rejected: ReturnType<typeof readAttestations>['rejected'] = []
  for (let i = 0; i < events.length; i += VERIFY_SLICE) {
    const part = readAttestations(events.slice(i, i + VERIFY_SLICE))
    accepted.push(...part.accepted)
    rejected.push(...part.rejected)
    if (i + VERIFY_SLICE < events.length) await new Promise((r) => setImmediate(r))
  }
  return { accepted, rejected }
}

export interface LedgerAuditOptions {
  /** Events asked for per relay query. */
  pageSize: number
  /** Most events this ledger may contribute before the read stops and says so. */
  ledgerLimit: number
  /** Nullifiers per `#n` query when looking for other claimants. */
  crossCheckBatch: number
  /** Unix seconds, inclusive. */
  since?: number
  /** Unix seconds, inclusive. */
  until?: number
}

export interface RefusedEvent {
  eventId: string
  defect: AttestationDefect
  at: number
}

export interface DuplicateClaim {
  ledgerPubkey: string
  /** False when another ledger key published this claim. */
  sameLedger: boolean
  commitment: string
  eventId: string
  at: number
}

export interface LedgerDuplicate {
  nullifier: string
  /** Every copy agrees on commitment and author: a republished sweep, not a finding. */
  benign: boolean
  /** At least one claim on this token comes from a different ledger key. */
  crossLedger: boolean
  occurrences: DuplicateClaim[]
}

export interface LedgerAudit {
  ledgerPubkey: string
  redemptions: number
  /**
   * Distinct tokens among those attestations. `redemptions` counts events, as
   * every endpoint here always has, so a republished record counts twice there
   * and once here. This is the figure for "how many tokens did it take".
   */
  tokens: number
  units: string[]
  /** Conflicting duplicates within this ledger only, as `summarise` has always counted. */
  conflicts: number
  firstAt?: number
  lastAt?: number
  attestations: Array<Pick<AuditedAttestation, 'nullifier' | 'commitment' | 'unit' | 'eventId' | 'at' | 'version'>>
  /**
   * Events that NAME this key as author and that the reader will not accept.
   *
   * Not "the merchant's mistakes": relays do not all check signatures, so a
   * `bad_signature` here is by definition an event the key did not sign. It is
   * listed because an auditor needs to see what is circulating under the name.
   */
  refused: RefusedEvent[]
  refusedReasons: Record<string, number>
  /** Duplicates touching a nullifier this ledger published, conflicts first. */
  duplicates: LedgerDuplicate[]
  /** Conflicting duplicates including claims by other ledgers. */
  conflictsWithOtherLedgers: number
  period: { since?: number; until?: number }
  coverage: {
    /** The read stopped at `ledgerLimit`; older events were not fetched. */
    truncated: boolean
    ledgerLimit: number
    pages: number
    /** Every cross-ledger query answered. False means other claimants may be missing. */
    crossCheckComplete: boolean
  }
}

/**
 * Page backwards through one author's events.
 *
 * Nostr has no cursor, only `until`. Events can share a `created_at`, so each
 * page re-asks from the oldest second already seen (inclusive) and de-duplicates
 * by id. A page that adds nothing new ends the walk, which is what keeps a relay
 * that ignores `until` (or a stub that ignores filters) from looping forever.
 */
async function pageAuthor(
  query: Query,
  key: string,
  opts: LedgerAuditOptions,
): Promise<{ events: Event[]; truncated: boolean; pages: number }> {
  const seen = new Map<string, Event>()
  let until = opts.until
  let pages = 0
  // Set when more events share one second than a page holds. Nostr cannot
  // page within a second, so the rest of that second is unreachable, and the
  // read is reported as truncated rather than as complete.
  let sameSecondOverflow = false
  // What one page can hold. Starts at what was asked for, and drops to what the
  // relay really returns once a short page turns out not to have been the end:
  // strfry, for one, caps every filter at 500 whatever `limit` says.
  let cap = opts.pageSize
  let previousShort: number | undefined
  for (;;) {
    const filter: Filter = { kinds: [ATTESTATION_KIND], authors: [key], limit: opts.pageSize }
    if (opts.since !== undefined) filter.since = opts.since
    if (until !== undefined) filter.until = until
    const page = await query(filter)
    pages++

    let added = 0
    let oldest = Number.POSITIVE_INFINITY
    for (const e of page) {
      // Defensive: a relay that ignores `authors` must not put another stall's
      // events into this one's audit.
      if (e.pubkey !== key) continue
      if (opts.since !== undefined && e.created_at < opts.since) continue
      if (opts.until !== undefined && e.created_at > opts.until) continue
      if (!seen.has(e.id)) {
        seen.set(e.id, e)
        added++
      }
      if (e.created_at < oldest) oldest = e.created_at
    }

    if (seen.size >= opts.ledgerLimit) {
      const events = [...seen.values()].sort((a, b) => b.created_at - a.created_at)
      return { events: events.slice(0, opts.ledgerLimit), truncated: true, pages }
    }
    if (!Number.isFinite(oldest)) break
    // A short page is NOT taken as the end. A relay may hold fewer per page than
    // was asked for, and stopping there is the silent truncation this module
    // exists to prevent. The walk ends only when asking further back adds nothing.
    if (added > 0 && previousShort !== undefined) cap = Math.min(cap, previousShort)
    previousShort = page.length < cap ? page.length : undefined
    if (added === 0) {
      if (until !== undefined && until < oldest) break
      // Re-asked the oldest second and got nothing new. If the relay filled a
      // whole page with it, there may be more in that second than it will show.
      if (until === oldest && page.length >= cap) sameSecondOverflow = true
      until = oldest - 1
    } else {
      until = oldest
    }
    if (opts.since !== undefined && until < opts.since) break
  }
  return { events: [...seen.values()], truncated: sameSecondOverflow, pages }
}

/**
 * Other ledgers' claims on the nullifiers this one published.
 *
 * A failed batch is not fatal: the merchant's own record is still complete, and
 * the answer says the cross-check is not, so a clean result is never claimed on
 * a partial read.
 */
async function otherClaims(
  query: Query,
  key: string,
  nullifiers: string[],
  batch: number,
): Promise<{ claims: AuditedAttestation[]; complete: boolean }> {
  const wanted = new Set(nullifiers)
  const claims = new Map<string, AuditedAttestation>()
  let complete = true
  for (let i = 0; i < nullifiers.length; i += batch) {
    const chunk = nullifiers.slice(i, i + batch)
    // An explicit limit, because a relay's default page is smaller than a
    // batch can answer, and a full page means claims may have been cut off.
    const limit = chunk.length * CLAIMS_PER_NULLIFIER
    try {
      const events = await query({ kinds: [ATTESTATION_KIND], '#n': chunk, limit })
      // Full against what was asked, or against the most a relay commonly
      // returns: either way more claims may exist than came back.
      if (events.length >= Math.min(limit, RELAY_PAGE_FLOOR)) complete = false
      for (const a of (await readInSlices(events.filter((e) => e.pubkey !== key))).accepted) {
        if (a.ledgerPubkey !== key && wanted.has(a.nullifier)) claims.set(a.eventId, a)
      }
    } catch {
      complete = false
    }
  }
  return { claims: [...claims.values()], complete }
}

export async function auditLedger(
  query: Query,
  key: string,
  opts: LedgerAuditOptions,
): Promise<LedgerAudit> {
  const { events, truncated, pages } = await pageAuthor(query, key, opts)
  const { accepted, rejected } = await readInSlices(events)
  const mine = accepted.filter((a) => a.ledgerPubkey === key)
  const createdAt = new Map(events.map((e) => [e.id, e.created_at * 1000]))

  const ownNullifiers = [...new Set(mine.map((a) => a.nullifier))]
  const { claims, complete } = await otherClaims(query, key, ownNullifiers, opts.crossCheckBatch)

  const ownSet = new Set(ownNullifiers)
  const duplicates: LedgerDuplicate[] = findDuplicates([...mine, ...claims])
    .filter((d) => ownSet.has(d.nullifier))
    .map((d) => ({
      nullifier: d.nullifier,
      benign: d.benign,
      crossLedger: d.occurrences.some((o) => o.ledgerPubkey !== key),
      occurrences: d.occurrences
        .map((o) => ({
          ledgerPubkey: o.ledgerPubkey,
          sameLedger: o.ledgerPubkey === key,
          commitment: o.commitment,
          eventId: o.eventId,
          at: o.at,
        }))
        .sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId)),
    }))
    .sort(
      (a, b) =>
        Number(a.benign) - Number(b.benign) ||
        Number(b.crossLedger) - Number(a.crossLedger) ||
        a.nullifier.localeCompare(b.nullifier),
    )

  return {
    ...summarise(mine, key),
    tokens: new Set(mine.map((a) => a.nullifier)).size,
    attestations: mine
      .sort((a, b) => b.at - a.at || a.eventId.localeCompare(b.eventId))
      .map(({ nullifier, commitment, unit, eventId, at, version }) => ({
        nullifier,
        commitment,
        unit,
        eventId,
        at,
        version,
      })),
    refused: rejected
      .map((r) => ({ eventId: r.eventId, defect: r.defect, at: createdAt.get(r.eventId) ?? 0 }))
      .sort((a, b) => b.at - a.at || a.eventId.localeCompare(b.eventId)),
    refusedReasons: tallyDefects(rejected),
    duplicates,
    conflictsWithOtherLedgers: duplicates.filter((d) => !d.benign).length,
    period: {
      ...(opts.since !== undefined ? { since: opts.since } : {}),
      ...(opts.until !== undefined ? { until: opts.until } : {}),
    },
    coverage: {
      truncated,
      ledgerLimit: opts.ledgerLimit,
      pages,
      crossCheckComplete: complete,
    },
  }
}

/**
 * A bounded cache whose `set` REPLACES, with one TTL for every entry.
 *
 * Oldest-written is evicted first when full. A write moves the key to the back,
 * so insertion order stays expiry order.
 */
export function createReplacingCache<V>(ttlMs: number, capacity: number) {
  const entries = new Map<string, { value: V; expiresAt: number }>()
  return {
    get(key: string, now: number): V | undefined {
      const entry = entries.get(key)
      if (!entry) return undefined
      if (entry.expiresAt <= now) {
        entries.delete(key)
        return undefined
      }
      return entry.value
    },
    set(key: string, value: V, now: number): void {
      entries.delete(key)
      while (entries.size >= capacity) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      entries.set(key, { value, expiresAt: now + ttlMs })
    },
    size(): number {
      return entries.size
    },
  }
}

/**
 * Parse `since`/`until` from a query string: unix seconds, non-negative integers.
 * Returns an error sentence rather than throwing, so the route answers 400.
 */
export function parsePeriod(
  params: URLSearchParams,
  nowSeconds: number,
): { since?: number; until?: number } | { error: string } {
  const read = (name: string): number | undefined | string => {
    const raw = params.get(name)
    if (raw === null || raw === '') return undefined
    if (!/^\d{1,12}$/.test(raw)) return `${name} must be unix seconds`
    return Number(raw)
  }
  const since = read('since')
  const until = read('until')
  if (typeof since === 'string') return { error: since }
  if (typeof until === 'string') return { error: until }
  if (since !== undefined && until !== undefined && since > until) {
    return { error: 'since must not be after until' }
  }
  if (since !== undefined && since > nowSeconds + 300) return { error: 'since is in the future' }
  return { since, until }
}
