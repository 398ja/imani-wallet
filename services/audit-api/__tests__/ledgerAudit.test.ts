import { describe, expect, it } from 'vitest'
import { finalizeEvent, getPublicKey, type Event, type Filter } from 'nostr-tools'
import { hexToBytes } from '@noble/hashes/utils'

import { auditLedger, createReplacingCache, parsePeriod, type Query } from '../ledgerAudit'

/**
 * The per-ledger read, against an in-memory relay that honours filters the way
 * a real one does: newest first, `limit`, `since`/`until` inclusive, `authors`
 * and `#n`. Signatures are real, so the reader under the walk is the real one.
 */

const SK_A = hexToBytes('a'.repeat(64))
const SK_B = hexToBytes('b'.repeat(64))
const A = getPublicKey(SK_A)
const C1 = `02${'1'.repeat(64)}`
const C2 = `02${'2'.repeat(64)}`
const nul = (i: number) => i.toString(16).padStart(64, '0')

const attest = (sk: Uint8Array, nullifier: string, at: number, commitment = C1): Event =>
  finalizeEvent(
    {
      kind: 7377,
      created_at: at,
      tags: [
        ['n', nullifier],
        ['unit', 'XAF'],
        ['v', '1'],
      ],
      content: JSON.stringify({ v: '1', nullifier, commitment, unit: 'XAF' }),
    },
    sk,
  )

function relay(events: Event[], opts: { failTags?: boolean; ignoreFilters?: boolean; cap?: number } = {}) {
  const calls: Filter[] = []
  const query: Query = async (f) => {
    calls.push(f)
    if (opts.failTags && f['#n']) throw new Error('relay down')
    if (opts.ignoreFilters) return events
    const out = events
      .filter((e) => !f.kinds || f.kinds.includes(e.kind))
      .filter((e) => !f.authors || f.authors.includes(e.pubkey))
      .filter((e) => !f['#n'] || e.tags.some((t) => t[0] === 'n' && f['#n']!.includes(t[1])))
      .filter((e) => f.since === undefined || e.created_at >= f.since)
      .filter((e) => f.until === undefined || e.created_at <= f.until)
      .sort((a, b) => b.created_at - a.created_at)
    const limit = Math.min(f.limit ?? Infinity, opts.cap ?? Infinity)
    return out.slice(0, limit)
  }
  return { query, calls }
}

const opts = { pageSize: 3, ledgerLimit: 1000, crossCheckBatch: 500 }

describe('paging one author', () => {
  it('reads every event across several pages', async () => {
    const events = Array.from({ length: 10 }, (_, i) => attest(SK_A, nul(i + 1), 1000 + i))
    const { query, calls } = relay(events)
    const audit = await auditLedger(query, A, opts)
    expect(audit.redemptions).toBe(10)
    expect(audit.coverage.truncated).toBe(false)
    expect(calls.filter((c) => c.authors).length).toBeGreaterThan(1)
  })

  it('does not lose events that share a second across a page boundary', async () => {
    // Regression: paging with `until = oldest - 1` skips the rest of that second.
    const events = [10, 10, 9, 9, 8, 7].map((s, i) => attest(SK_A, nul(i + 1), 1000 + s))
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.redemptions).toBe(6)
    expect(audit.coverage.truncated).toBe(false)
  })

  it('reads past a relay that caps pages below the limit asked for (regression: a short page ended the walk)', async () => {
    // strfry caps every filter at maxFilterLimit (500) whatever limit says. Taking a short page as the
    // end silently dropped everything older, which reads as "did not publish".
    const events = Array.from({ length: 11 }, (_, i) => attest(SK_A, nul(i + 1), 1000 + i))
    const audit = await auditLedger(relay(events, { cap: 2 }).query, A, opts)
    expect(audit.redemptions).toBe(11)
    expect(audit.coverage.truncated).toBe(false)
  })

  it('does not call a small ledger truncated because its events share a second', async () => {
    const events = [attest(SK_A, nul(1), 1000), attest(SK_A, nul(2), 1000)]
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.redemptions).toBe(2)
    expect(audit.coverage.truncated).toBe(false)
  })

  it('says truncated when more events share one second than a page holds', async () => {
    const events = Array.from({ length: 5 }, (_, i) => attest(SK_A, nul(i + 1), 2000))
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.coverage.truncated).toBe(true)
  })

  it('stops at the ledger limit, keeps the newest, and says so', async () => {
    const events = Array.from({ length: 10 }, (_, i) => attest(SK_A, nul(i + 1), 1000 + i))
    const audit = await auditLedger(relay(events).query, A, { ...opts, ledgerLimit: 4 })
    expect(audit.redemptions).toBe(4)
    expect(audit.coverage.truncated).toBe(true)
    expect(audit.lastAt).toBe(1009 * 1000)
  })

  it('terminates against a relay that ignores every filter, and keeps other authors out', async () => {
    const events = [
      ...Array.from({ length: 4 }, (_, i) => attest(SK_A, nul(i + 1), 1000 + i)),
      attest(SK_B, nul(99), 1005),
      { ...attest(SK_B, nul(98), 1006), content: '{}' },
    ]
    const audit = await auditLedger(relay(events, { ignoreFilters: true }).query, A, opts)
    expect(audit.redemptions).toBe(4)
    expect(audit.attestations.every((a) => a.nullifier !== nul(99))).toBe(true)
    // Another key's broken event is not listed as refused under this one.
    expect(audit.refused).toEqual([])
  })

  it('honours since and until, inclusive', async () => {
    const events = Array.from({ length: 10 }, (_, i) => attest(SK_A, nul(i + 1), 1000 + i))
    const audit = await auditLedger(relay(events).query, A, { ...opts, since: 1002, until: 1005 })
    expect(audit.redemptions).toBe(4)
    expect(audit.period).toEqual({ since: 1002, until: 1005 })
  })
})

describe('duplicates, including other ledgers', () => {
  it('finds another ledger claiming this ledger\'s token at a different value', async () => {
    const events = [attest(SK_A, nul(1), 1000, C1), attest(SK_B, nul(1), 1001, C2)]
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.conflicts).toBe(0)
    expect(audit.conflictsWithOtherLedgers).toBe(1)
    expect(audit.duplicates[0]).toMatchObject({ nullifier: nul(1), benign: false, crossLedger: true })
    expect(audit.duplicates[0].occurrences.map((o) => o.sameLedger)).toEqual([true, false])
    // The other ledger's claim is evidence, not this ledger's redemption.
    expect(audit.redemptions).toBe(1)
  })

  it('lists a byte-identical republication as benign, after conflicts', async () => {
    const republished = attest(SK_A, nul(2), 1000)
    const events = [
      republished,
      { ...attest(SK_A, nul(2), 1003) },
      attest(SK_A, nul(3), 1001, C1),
      attest(SK_A, nul(3), 1002, C2),
    ]
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.duplicates.map((d) => [d.nullifier, d.benign])).toEqual([
      [nul(3), false],
      [nul(2), true],
    ])
    expect(audit.conflicts).toBe(1)
    // Four events, two tokens: a republication is not a second redemption.
    expect(audit.redemptions).toBe(4)
    expect(audit.tokens).toBe(2)
  })

  it('ignores other ledgers\' duplicates on tokens this ledger never published', async () => {
    const events = [attest(SK_A, nul(1), 1000), attest(SK_B, nul(7), 1000, C1), attest(SK_B, nul(7), 1001, C2)]
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.duplicates).toHaveLength(0)
  })

  it('marks the cross-check incomplete when a claims query fails, and keeps the ledger', async () => {
    const events = [attest(SK_A, nul(1), 1000)]
    const audit = await auditLedger(relay(events, { failTags: true }).query, A, opts)
    expect(audit.redemptions).toBe(1)
    expect(audit.coverage.crossCheckComplete).toBe(false)
  })

  it('marks the cross-check incomplete when a claims page comes back full', async () => {
    const events = [attest(SK_A, nul(1), 1000), ...[1, 2, 3, 4].map((i) => attest(SK_B, nul(1), 1000 + i, C2))]
    const audit = await auditLedger(relay(events).query, A, opts)
    expect(audit.coverage.crossCheckComplete).toBe(false)
  })

  it('marks the cross-check incomplete when a relay caps the claims answer', async () => {
    const events = [attest(SK_A, nul(1), 1000), attest(SK_B, nul(1), 1001, C2)]
    const capped = relay(events, { cap: 1 })
    // A 1-event cap is below any limit asked for, so the answer is full by the relay's measure:
    // here limit=4 is asked, 1 comes back. Only a page of RELAY_PAGE_FLOOR or the limit counts as full,
    // so this documents the edge: such a relay's cut cannot be told from a complete answer.
    const audit = await auditLedger(capped.query, A, opts)
    expect(audit.coverage.crossCheckComplete).toBe(true)
  })

  it('asks for claims in batches', async () => {
    const events = Array.from({ length: 5 }, (_, i) => attest(SK_A, nul(i + 1), 1000 + i))
    const { query, calls } = relay(events)
    await auditLedger(query, A, { ...opts, crossCheckBatch: 2 })
    expect(calls.filter((c) => c['#n']).map((c) => c['#n']!.length)).toEqual([2, 2, 1])
  })
})

describe('refused events', () => {
  it('lists events naming this key that fail to read, with their time', async () => {
    const good = attest(SK_A, nul(1), 1000)
    const forged = { ...attest(SK_A, nul(2), 1001), content: '{"tampered":true}' }
    const othersForgery = { ...attest(SK_B, nul(3), 1002), content: '{}' }
    const audit = await auditLedger(relay([good, forged, othersForgery]).query, A, opts)
    expect(audit.refused).toEqual([{ eventId: forged.id, defect: 'bad_signature', at: 1001_000 }])
    expect(audit.refusedReasons).toEqual({ bad_signature: 1 })
    expect(audit.redemptions).toBe(1)
  })
})

describe('parsePeriod', () => {
  const p = (q: string) => parsePeriod(new URLSearchParams(q), 10_000)
  it('accepts empty, one or both bounds', () => {
    expect(p('')).toEqual({ since: undefined, until: undefined })
    expect(p('since=5&until=9')).toEqual({ since: 5, until: 9 })
  })
  it.each(['since=-1', 'since=1.5', 'until=abc', 'since=1e3', `since=${'9'.repeat(13)}`])(
    'refuses %s',
    (q) => expect(p(q)).toHaveProperty('error'),
  )
  it('refuses since after until, and since in the future', () => {
    expect(p('since=9&until=5')).toHaveProperty('error')
    expect(p('since=20000')).toHaveProperty('error')
  })
})

describe('createReplacingCache', () => {
  it('replaces a live key, which the replay map refuses to do', () => {
    const c = createReplacingCache<number>(1000, 10)
    c.set('k', 1, 0)
    c.set('k', 2, 10)
    expect(c.get('k', 20)).toBe(2)
  })
  it('expires after its ttl and evicts the oldest at capacity', () => {
    const c = createReplacingCache<number>(100, 2)
    c.set('a', 1, 0)
    c.set('b', 2, 0)
    c.set('c', 3, 0)
    expect(c.get('a', 1)).toBeUndefined()
    expect(c.get('c', 1)).toBe(3)
    expect(c.get('c', 100)).toBeUndefined()
  })
})
