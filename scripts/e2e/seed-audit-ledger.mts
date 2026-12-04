/**
 * Seeds a relay with a realistic redemption ledger for the merchant-audit end-to-end run
 * (imani-support-agent ADR 0017). Real signatures and real commitments, so audit-api's
 * reader treats them exactly as it would a wallet's.
 *
 *   node --import tsx scripts/e2e/seed-audit-ledger.mts ws://127.0.0.1:17777
 *
 * Prints JSON: the ledger keys and what an audit must find.
 */
import { finalizeEvent, getPublicKey, type Event } from 'nostr-tools'
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool'
import WebSocket from 'ws'
import { hexToBytes } from '@noble/hashes/utils'

import { commitTo } from '../../src/lib/audit'

useWebSocketImplementation(WebSocket)

const relay = process.argv[2] ?? 'ws://127.0.0.1:17777'
const SK_A = hexToBytes('1a'.repeat(32))
const SK_B = hexToBytes('2b'.repeat(32))
const A = getPublicKey(SK_A)
const B = getPublicKey(SK_B)

const DAY = 86_400
const start = Math.floor(Date.UTC(2026, 9, 1, 9, 0, 0) / 1000)
const nullifier = (i: number) => (0x1000 + i).toString(16).padStart(64, '0')

const attest = (sk: Uint8Array, n: string, at: number, amount: number, blind: bigint): Event =>
  finalizeEvent(
    {
      kind: 7377,
      created_at: at,
      tags: [['n', n], ['unit', 'XAF'], ['v', '2']],
      content: JSON.stringify({ v: '2', nullifier: n, commitment: commitTo(amount, blind), unit: 'XAF' }),
    },
    sk,
  )

const events: Event[] = []
const openings: { nullifier: string; amount: number; blind: string }[] = []
let i = 0
// 30 trading days, 4 redemptions a day, with a 10-day silence after day 14. Several share a second,
// so audit-api has to page within a second's boundary.
for (let d = 0; d < 40; d++) {
  if (d >= 15 && d < 25) continue
  for (let k = 0; k < 4; k++) {
    const blind = BigInt(1000 + i)
    const amount = 500 * (1 + (i % 5))
    const at = start + d * DAY + (k < 2 ? 0 : k * 60)
    events.push(attest(SK_A, nullifier(i), at, amount, blind))
    if (i < 3) openings.push({ nullifier: nullifier(i), amount, blind: blind.toString(16) })
    i++
  }
}
const redemptions = i
// The sweep republishing a record: byte-identical content, a later second. Benign.
events.push(attest(SK_A, nullifier(5), start + 5 * DAY + 3600, 500 * (1 + (5 % 5)), BigInt(1005)))
// Another ledger claiming one of A's tokens at another value. A conflict across ledgers.
events.push(attest(SK_B, nullifier(7), start + 7 * DAY + 7200, 99_999, BigInt(7)))
// An event naming A as author with a broken signature. Refused, and not A's doing.
const forged = attest(SK_A, nullifier(9_999), start + 30 * DAY, 1, BigInt(1))
events.push({ ...forged, content: forged.content.replace('"v":"2"', '"v":"2","x":1') })

const pool = new SimplePool()
let ok = 0
for (const e of events) {
  try {
    await Promise.any(pool.publish([relay], e))
    ok++
  } catch {
    // a forged event may be refused by a relay that checks signatures; that is fine
  }
}
pool.close([relay])
// Read back what the relay actually kept: a publish that "resolved" is not proof it was stored.
const check = new SimplePool()
const stored = await check.querySync([relay], { kinds: [7377], authors: [A, B], limit: 5000 })
check.close([relay])
console.log(JSON.stringify({ ledgerA: A, ledgerB: B, published: ok, stored: stored.length, expect: { redemptions, refusedAtMost: 1, conflicts: 1, benign: 1, gapDays: 10 }, openings }))
process.exit(0)
