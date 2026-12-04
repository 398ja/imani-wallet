/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { finalizeEvent, type Event } from 'nostr-tools'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { schnorr } from '@noble/curves/secp256k1.js'

/**
 * The merchant's view of their own published ledger.
 *
 * The property under test is not layout, it is HONESTY: this screen must show
 * the merchant what an external auditor sees, computed by the same reader, and
 * it must never print an amount. A panel that quietly ran a friendlier check —
 * or read local rows instead of the relay — would be reassurance about nothing.
 */

const LEDGER_SK = hexToBytes('a'.repeat(64))
const OTHER_SK = hexToBytes('b'.repeat(64))
const commitment = (seed: string) => `02${seed.repeat(64).slice(0, 64)}`

let relayEvents: Event[] = []
let relayThrows = false

vi.mock('../../lib/relay', () => ({
  allEvents: async () => {
    if (relayThrows) throw new Error('relay unreachable')
    return relayEvents
  },
}))

// The real reader runs. Only the KEY derivation is stubbed, because it needs a
// signer — stubbing the reader would defeat the point of the screen.
vi.mock('../../lib/attestation', async () => {
  const { schnorr } = await import('@noble/curves/secp256k1.js')
  const { bytesToHex } = await import('@noble/hashes/utils')
  return {
    ledgerPubkey: () => bytesToHex(schnorr.getPublicKey(LEDGER_SK)),
    reconcileAttestations: async () => ({ checked: 0, missing: 0, republished: 0 }),
  }
})

let walletThrows = false
vi.mock('../../lib/wallet', () => ({
  // Able to throw, which the original mock could not: it returned [] always, so
  // the sweep's failure path was unreachable from jsdom and shipped broken.
  // Driving the real screen in a real browser is what exposed it.
  listTransactions: async () => {
    if (walletThrows) throw new Error('Wallet not opened yet — call openWallet(userId) first.')
    return []
  },
  recordAttestationReceipt: async () => {},
  onWalletChanged: () => () => {},
}))

// The Cashlink status refresh asks the gateway; nothing here has Cashlinks to ask about.
vi.mock('../../lib/cashbackVouchers', () => ({
  checkCashlinks: async () => ({ complete: true, lastCheckedAt: undefined }),
  lastCashlinkCheck: () => undefined,
}))

const { LedgerPage } = await import('../LedgerPage')

const attest = (sk: Uint8Array, nullifier: string, c = commitment('1'), unit = 'XAF'): Event =>
  finalizeEvent(
    {
      kind: 7377,
      created_at: 1_700_000_000,
      tags: [
        ['n', nullifier],
        ['unit', unit],
        ['v', '1'],
      ],
      content: JSON.stringify({ v: '1', nullifier, commitment: c, unit }),
    },
    sk,
  )

/**
 * The value rendered against a labelled row.
 *
 * `getByText('1')` is ambiguous the moment two rows show the same number —
 * redemptions and refused both read "1" in the forgery test — and an ambiguous
 * query fails loudly rather than silently asserting the wrong row, which is why
 * this reads the value as the label's SIBLING instead.
 */
const valueFor = (label: string) => {
  const row = screen.getByText(label).closest('div')
  return within(row as HTMLElement).getAllByText(/.+/).pop()?.textContent
}

const paint = () =>
  render(
    <MemoryRouter>
      <LedgerPage stallPubkey={"bb".repeat(32)} />
    </MemoryRouter>,
  )

afterEach(cleanup)
beforeEach(() => {
  relayEvents = []
  relayThrows = false
  walletThrows = false
})

describe('what the merchant is shown about their own stream', () => {
  it('reports what is actually published, read back from the relay', async () => {
    relayEvents = [attest(LEDGER_SK, 'n1'), attest(LEDGER_SK, 'n2')]
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    expect(valueFor('Redemptions published')).toBe('2')
  })

  it('counts a republished redemption once, not once per copy', async () => {
    // Check now republishes byte-identical copies. Counting events read 68
    // against the sweep's 57 for one merchant (2026-11-29).
    const one = attest(LEDGER_SK, 'n1')
    relayEvents = [one, attest(LEDGER_SK, 'n1'), attest(LEDGER_SK, 'n2')]
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    expect(valueFor('Redemptions published')).toBe('2')
  })

  it('never counts another stall\'s records as its own', async () => {
    // The pseudonym only works if one query means one stall. Pooling two ledger
    // keys would inflate this merchant's count with someone else's trade.
    relayEvents = [attest(LEDGER_SK, 'n1'), attest(OTHER_SK, 'n2'), attest(OTHER_SK, 'n3')]
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    expect(valueFor('Redemptions published')).toBe('1')
  })

  it('does not count a forged record, even under this merchant\'s own key', async () => {
    // The reader verifies signatures, and this screen must inherit that rather
    // than trusting anything tagged with the right pubkey.
    const genuine = attest(LEDGER_SK, 'n1')
    relayEvents = [genuine, { ...attest(LEDGER_SK, 'n2'), sig: 'f'.repeat(128) } as Event]
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    expect(valueFor('Redemptions published')).toBe('1')
    expect(valueFor('Unreadable records')).toBe('1')
  })

  it('NEVER prints an amount', async () => {
    // The commitments are what keep a stall's takings private. This screen has
    // no field for a value and must never grow one — a merchant reads their own
    // figures in their transaction list, where they are not public.
    relayEvents = [attest(LEDGER_SK, 'n1')]
    const { container } = paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    // The commitment is a public value, but printing it beside a known amount
    // invites treating it as if it were private. It is deliberately not shown.
    expect(container.textContent).not.toContain(commitment('1'))
  })
})

describe('conflicts', () => {
  it('stays quiet when the sweep has republished a record byte-identically', async () => {
    // Derived blinds make republication identical BY DESIGN. Flagging it would
    // make the merchant think the button they just pressed broke something.
    relayEvents = [attest(LEDGER_SK, 'n1'), attest(LEDGER_SK, 'n1')]
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    expect(screen.queryByText('Conflicting records')).toBeNull()
  })

  it('raises the alarm when one coupon carries two different claims', async () => {
    relayEvents = [
      attest(LEDGER_SK, 'n1', commitment('1')),
      attest(LEDGER_SK, 'n1', commitment('7')),
    ]
    paint()
    await waitFor(() => expect(screen.getByText('Conflicting records')).toBeTruthy())
    expect(screen.getByText(/should not happen/)).toBeTruthy()
  })
})

describe('the ledger ID (#324)', () => {
  /**
   * The merchant must be able to hand this to an auditor, so it stays, but the
   * 64 characters are folded behind a deliberate step and Copy is the path.
   */
  it('keeps the raw ID folded until asked for, and Copy takes the whole value', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const id = bytesToHex(schnorr.getPublicKey(LEDGER_SK))

    paint()
    const value = await waitFor(() => screen.getByText(id))
    expect(value.closest('details')?.open).toBe(false)
    expect(screen.getByText('Show ledger ID').tagName).toBe('SUMMARY')

    fireEvent.click(screen.getByRole('button', { name: /Copy ledger ID/ }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(id))
    vi.unstubAllGlobals()
  })
})

describe('when the relay cannot be reached', () => {
  it('says so without implying the merchant has lost anything', async () => {
    // A read failure is not a fault in the books. The wording has to keep those
    // apart, or a network blip reads as missing money.
    relayThrows = true
    paint()
    await waitFor(() => expect(screen.getByText(/Could not reach the network/)).toBeTruthy())
    expect(screen.getByText(/records are unaffected/)).toBeTruthy()
  })
})

describe('the sweep button', () => {
  it('says something when the sweep fails, instead of going silent', async () => {
    // Observed in a real browser before this was fixed: the promise rejected,
    // the button re-enabled itself, and the screen rendered NOTHING. To a
    // merchant that is a dead button, not a failure they can act on.
    //
    // The sweep reaches IndexedDB through `listTransactions`, which throws
    // whenever the store is not open — a real state, and the exact error seen.
    relayEvents = [attest(LEDGER_SK, 'n1')]
    walletThrows = true
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())

    fireEvent.click(screen.getByText('Check now'))

    await waitFor(() => expect(screen.getByText(/Could not finish the check/)).toBeTruthy())
    // And it must not claim anything was changed, because nothing was.
    expect(screen.getByText(/Nothing was changed/)).toBeTruthy()
  })

  it('re-enables the button so a failure is retryable', async () => {
    relayEvents = [attest(LEDGER_SK, 'n1')]
    walletThrows = true
    paint()
    await waitFor(() => expect(screen.getByText('Redemptions published')).toBeTruthy())
    fireEvent.click(screen.getByText('Check now'))
    await waitFor(() => expect(screen.getByText(/Could not finish/)).toBeTruthy())
    expect((screen.getByText('Check now').closest('button') as HTMLButtonElement).disabled).toBe(false)
  })
})
