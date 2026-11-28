/**
 * @vitest-environment jsdom
 *
 * The merchant's voucher screens: the list they reach from the menu, and the
 * record behind one row.
 *
 * Two things matter beyond "it renders", and both are about a merchant being
 * able to trust what is on screen:
 *
 *  - **The default hides expired vouchers and the screen says so.** A count
 *    that included what the list is not showing, or a switch that silently
 *    filtered without a label, is the kind of quiet disagreement that makes a
 *    merchant stop believing the numbers.
 *  - **The record never overstates its evidence.** "Signed by this stall" must
 *    not appear on a sale with no signature, and an unwarranted sale must not
 *    be reported as cash.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'

const DAY = 86_400_000

const STALL_SK = '9'.repeat(63) + '1'
const STALL = bytesToHex(schnorr.getPublicKey(hexToBytes(STALL_SK)))

const NONCE = 'nonce-one'

// The rows as they are STORED, not as `toTransaction` returns them: these go
// through the real converter, which is the point — a fixture in the parsed
// shape would not catch a field this screen reads under the wrong spelling.
function issued({
  id,
  amount = 1000,
  inDays,
  warrant,
}: {
  id: string
  amount?: number
  inDays?: number
  warrant?: string
}) {
  return {
    id: `issued:${id}`,
    type: 'issued',
    direction: 'out',
    amount,
    unit: 'XAF',
    decimals: 0,
    timestamp: Date.now() - DAY,
    memo: `Voucher ${id}`,
    // Camel case: the only spelling `toTransaction` reads for these.
    voucherId: id,
    ...(inDays === undefined ? {} : { expiresAt: Date.now() + inDays * DAY }),
    ...(warrant ? { issuanceWarrant: warrant } : {}),
  }
}

function claim({ id, amount }: { id: string; amount: number }) {
  return {
    id: `received:${id}-${amount}`,
    type: 'received',
    direction: 'in',
    amount,
    unit: 'XAF',
    decimals: 0,
    timestamp: Date.now(),
    voucherId: id,
    merchantId: STALL,
  }
}

/** A genuine merchant warrant, signed by the stall this screen checks against. */
function warrantFor(total: number): string {
  return JSON.stringify({
    form: 'merchant',
    sale_total: total,
    face_decimals: 0,
    unit: 'XAF',
    nonce: NONCE,
    sig: bytesToHex(
      schnorr.sign(warrantSaleDigest(STALL, total, 0, 'XAF', NONCE), hexToBytes(STALL_SK)),
    ),
  })
}

const rows: Record<string, unknown>[] = []

vi.mock('../../lib/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wallet')>()),
  listTransactions: () => Promise.resolve(rows),
  onWalletChanged: () => () => {},
}))

// Identity resolution reaches the network in the row component; stubbed to the
// key itself so the list renders without a relay.
vi.mock('../../lib/identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/identity')>()),
  useIdentity: () => undefined,
}))

import { warrantSaleDigest } from '../../lib/issuanceWarrant'
import { IssuedCouponsPage, IssuedCouponPage, VoucherClaimsPage } from '../MerchantRecordPages'

afterEach(cleanup)

function showList(transactions: Record<string, unknown>[]) {
  rows.length = 0
  rows.push(...transactions)
  return render(
    <MemoryRouter>
      <IssuedCouponsPage />
    </MemoryRouter>,
  )
}

function showVoucher(voucherId: string, transactions: Record<string, unknown>[]) {
  rows.length = 0
  rows.push(...transactions)
  return render(
    <MemoryRouter initialEntries={[`/merchant/coupon/${voucherId}`]}>
      <Routes>
        <Route
          path="/merchant/coupon/:voucherId"
          element={<IssuedCouponPage pubkey={STALL} />}
        />
      </Routes>
    </MemoryRouter>,
  )
}

// The pie's hover title also says "N% claimed"; these tests read the page's own line.
const NOT_TITLES = { ignore: 'script, style, title' }

describe('the vouchers list', () => {
  it('shows the ones still valid, and says that is what it is showing', async () => {
    showList([issued({ id: 'live', inDays: 30 }), issued({ id: 'gone', inDays: -3 })])

    await waitFor(() => expect(screen.getByText('1 voucher still valid')).toBeTruthy())
    expect(screen.getByText('Voucher live')).toBeTruthy()
    expect(screen.queryByText('Voucher gone')).toBeNull()
  })

  it('brings the expired ones back when asked, and drops the qualifier', async () => {
    // Not a second screen: the customer most likely to present a coupon at a
    // counter is the one holding a coupon that has run out.
    showList([issued({ id: 'live', inDays: 30 }), issued({ id: 'gone', inDays: -3 })])

    await waitFor(() => expect(screen.getByText('1 voucher still valid')).toBeTruthy())
    fireEvent.click(screen.getByRole('switch', { name: /Include expired/ }))

    await waitFor(() => expect(screen.getByText('2 vouchers')).toBeTruthy())
    expect(screen.getByText('Voucher gone')).toBeTruthy()
  })

  it('says how many are behind the switch, so turning it on has a reason', async () => {
    showList([issued({ id: 'live', inDays: 30 }), issued({ id: 'gone', inDays: -3 })])

    await waitFor(() => expect(screen.getByText('1 voucher has run out')).toBeTruthy())
  })

  it('offers no switch when nothing has expired', async () => {
    // A control that changes nothing teaches a merchant that this control
    // does nothing.
    showList([issued({ id: 'live', inDays: 30 })])

    await waitFor(() => expect(screen.getByText('Voucher live')).toBeTruthy())
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('points at the expired ones rather than looking empty', async () => {
    // An empty list over a full history is the moment a merchant concludes
    // their records are gone.
    showList([issued({ id: 'gone', inDays: -3 })])

    await waitFor(() =>
      expect(
        screen.getByText(/Turn on .Include expired. to see the ones that have run out/),
      ).toBeTruthy(),
    )
  })

  it('takes a row to the voucher, not to the transaction that issued it', async () => {
    showList([issued({ id: 'live', inDays: 30 })])

    await waitFor(() => expect(screen.getByText('Voucher live')).toBeTruthy())
    const row = screen.getByRole('link', { name: /Voucher live/ })
    expect(row.getAttribute('href')).toBe('/merchant/coupon/live')
  })
})

describe('the claimed pie on each row', () => {
  const pie = (name: RegExp) => screen.findByRole('img', { name })
  const tone = (el: HTMLElement) => el.getAttribute('data-tone')

  it('shows the claimed share of each voucher, from its claims', async () => {
    showList([
      issued({ id: 'half', amount: 1000, inDays: 30 }),
      claim({ id: 'half', amount: 400 }),
      claim({ id: 'half', amount: 100 }),
      issued({ id: 'none', amount: 1000, inDays: 30 }),
    ])
    expect(await pie(/^50% claimed, expires in/)).toBeTruthy()
    expect(await pie(/^0% claimed, expires in/)).toBeTruthy()
    expect(document.querySelector('.lucide-clock')).toBeNull()
  })

  it('ignores claims in another unit, the same join the voucher screen uses', async () => {
    showList([
      issued({ id: 'v', amount: 1000, inDays: 30 }),
      { ...claim({ id: 'v', amount: 500 }), unit: 'EUR', decimals: 2 },
    ])
    expect(await pie(/^0% claimed/)).toBeTruthy()
  })

  it('caps an over-claimed voucher at 100%', async () => {
    showList([issued({ id: 'v', amount: 1000, inDays: 30 }), claim({ id: 'v', amount: 1500 })])
    expect(await pie(/^100% claimed/)).toBeTruthy()
  })

  it('is green when the voucher is fine', async () => {
    showList([issued({ id: 'v', amount: 1000, inDays: 30 }), claim({ id: 'v', amount: 400 })])
    expect(tone(await pie(/^40% claimed, expires in \d+ days$/))).toBe('fine')
  })

  it('is green with no expiry, and says so', async () => {
    showList([issued({ id: 'v', amount: 1000 }), claim({ id: 'v', amount: 400 })])
    expect(tone(await pie(/^40% claimed, no expiry$/))).toBe('fine')
  })

  it('is amber inside the week, with the countdown in words', async () => {
    showList([issued({ id: 'v', amount: 1000, inDays: 3.5 }), claim({ id: 'v', amount: 400 })])
    expect(tone(await pie(/^40% claimed, expires in 3 days$/))).toBe('soon')
    // The visible expiry text is still there.
    expect(screen.getByText(/^Expires /)).toBeTruthy()
  })

  it('is red on the last day', async () => {
    showList([issued({ id: 'v', amount: 1000, inDays: 0.5 }), claim({ id: 'v', amount: 400 })])
    expect(tone(await pie(/^40% claimed, expires in \d+ hours$/))).toBe('urgent')
  })

  it('is red once expired, and still says Expired in words', async () => {
    showList([issued({ id: 'gone', amount: 1000, inDays: -3 }), claim({ id: 'gone', amount: 250 })])
    await waitFor(() => expect(screen.getByText('1 voucher has run out')).toBeTruthy())
    fireEvent.click(screen.getByRole('switch', { name: /Include expired/ }))
    expect(tone(await pie(/^25% claimed, expired /))).toBe('urgent')
    expect(screen.getByText(/^Expired /)).toBeTruthy()
  })
})

describe('one voucher', () => {
  it('says how much has been claimed and how much is still out there', async () => {
    showVoucher('v1', [
      issued({ id: 'v1', amount: 1000, inDays: 30 }),
      claim({ id: 'v1', amount: 400 }),
      claim({ id: 'v1', amount: 250 }),
    ])

    await waitFor(() => expect(screen.getByText(/claimed/, NOT_TITLES)).toBeTruthy())
    // 650 claimed of 1000, so 350 still out there. Matched loosely because the
    // currency formatter separates FCFA from its figure with a non-breaking
    // space, which a literal written by hand does not contain.
    expect(screen.getByText(/650/)).toBeTruthy()
    expect(screen.getByText(/350/)).toBeTruthy()
    // The figures are WRITTEN, not only drawn: the bar is the fast path and
    // the words are the fact, so neither number may exist as a fill width
    // alone.
    expect(screen.getByText(/outstanding/)).toBeTruthy()
  })

  it('lists the transactions that claimed it, so the total can be checked', async () => {
    showVoucher('v1', [
      issued({ id: 'v1', amount: 1000, inDays: 30 }),
      claim({ id: 'v1', amount: 400 }),
    ])

    await waitFor(() => expect(screen.getByText('Claim')).toBeTruthy())
    // The '+' is the list row's own sign for money coming in.
    expect(screen.getByText(/\+.*400/)).toBeTruthy()
  })

  it('shows nothing claimed on a voucher that has not come back', async () => {
    showVoucher('v1', [issued({ id: 'v1', amount: 1000, inDays: 30 })])

    await waitFor(() => expect(screen.getByText(/claimed/, NOT_TITLES)).toBeTruthy())
    // Anchored to its own word rather than searched for loose: a bare "0" also
    // appears under Details as the currency's decimal count, and that match
    // would pass for the wrong reason.
    expect(screen.getByText(/claimed/, NOT_TITLES).textContent).toMatch(/\b0\b/)
    // Nothing claimed means the whole face value is still out there.
    expect(screen.getByText(/1[\s,]?000\s*outstanding/)).toBeTruthy()
    // No empty "Claims" box under a line that already said zero.
    expect(screen.queryByText('Claims')).toBeNull()
  })

  it('reports a stall-signed sale as a counter sale, authorised', async () => {
    showVoucher('v1', [issued({ id: 'v1', amount: 1000, inDays: 30, warrant: warrantFor(1000) })])

    await waitFor(() => expect(screen.getByText('At the counter')).toBeTruthy())
    expect(screen.getByText('Signed by this stall')).toBeTruthy()
    // Authorisation is not payment, and the screen has to say so.
    expect(screen.getByText(/it does not prove you were paid/)).toBeTruthy()
  })

  it('refuses to call an unsigned sale cash, or to call it authorised', async () => {
    // Every sale made before warrants shipped, and every sale made on a
    // terminal. Ordinary, and not something to invent a payment method over.
    showVoucher('v1', [issued({ id: 'v1', amount: 1000, inDays: 30 })])

    await waitFor(() => expect(screen.getByText('Not recorded')).toBeTruthy())
    expect(screen.getByText('No signature on file')).toBeTruthy()
    expect(screen.queryByText('Signed by this stall')).toBeNull()
    expect(screen.queryByText('At the counter')).toBeNull()
  })

  it('reports a card purchase as a card purchase', async () => {
    showVoucher('v1', [
      issued({
        id: 'v1',
        amount: 1000,
        inDays: 30,
        warrant: JSON.stringify({
          form: 'processor',
          sale_total: 1000,
          face_decimals: 0,
          unit: 'XAF',
          nonce: NONCE,
          ref: 'pi_123',
        }),
      }),
    ])

    await waitFor(() => expect(screen.getByText('Card')).toBeTruthy())
    // Twice over: once in the sentence a merchant reads, and once verbatim in
    // the raw warrant under Details, which is the copy they would quote.
    expect(screen.getAllByText(/pi_123/).length).toBeGreaterThan(0)
    expect(screen.getByText('Recorded by a processor')).toBeTruthy()
  })

  it('calls out a sale that no longer matches its own signature', async () => {
    // The one line that wants a human: the row and the signature filed beside
    // it disagree, which means one of the two changed after the fact.
    showVoucher('v1', [issued({ id: 'v1', amount: 9000, inDays: 30, warrant: warrantFor(1000) })])

    await waitFor(() => expect(screen.getByText('Does not match its signature')).toBeTruthy())
  })

  it('reports a missing customer receipt as ordinary, never as a fault', async () => {
    showVoucher('v1', [issued({ id: 'v1', amount: 1000, inDays: 30, warrant: warrantFor(1000) })])

    await waitFor(() => expect(screen.getByText('Not collected')).toBeTruthy())
    expect(screen.getByText(/its absence is never a fault/)).toBeTruthy()
  })

  it('answers plainly for a voucher these records have never seen', async () => {
    showVoucher('missing', [issued({ id: 'v1', inDays: 30 })])

    await waitFor(() => expect(screen.getByText('No record of this voucher.')).toBeTruthy())
  })

  it('goes back to the list it was opened from', async () => {
    showVoucher('v1', [issued({ id: 'v1', inDays: 30 })])

    await waitFor(() => expect(screen.getByText(/claimed/, NOT_TITLES)).toBeTruthy())
    expect(screen.getByRole('link', { name: /Vouchers/ }).getAttribute('href')).toBe(
      '/merchant/coupons',
    )
  })

  it('still reaches the transaction that issued it', async () => {
    // The voucher and its issuing movement are a pair. The transaction used to
    // be the way IN, so its back arrow carried the pairing; now that the way in
    // is the voucher list, the record itself has to carry it or the movement
    // becomes unreachable from the coupon it produced.
    showVoucher('v1', [issued({ id: 'v1', inDays: 30 })])

    await waitFor(() => expect(screen.getByText(/claimed/, NOT_TITLES)).toBeTruthy())
    expect(
      screen.getByRole('link', { name: /The sale this came from/ }).getAttribute('href'),
    ).toBe('/transaction/issued%3Av1')
  })

  it('calls a lapsed remainder lapsed, not outstanding', async () => {
    // Nobody can walk in with an expired coupon, so its remainder is not a
    // liability the stall still carries. Saying "outstanding" would overstate
    // what they owe; the number is the same and the word is not.
    showVoucher('v1', [issued({ id: 'v1', amount: 1000, inDays: -3 })])

    await waitFor(() => expect(screen.getByText(/claimed/, NOT_TITLES)).toBeTruthy())
    expect(screen.getByText(/lapsed/)).toBeTruthy()
    expect(screen.queryByText(/outstanding/)).toBeNull()
  })

  it('marks an expired voucher with the same red pie the list row used', async () => {
    // A merchant arrives here by tapping that row, so the mark they tapped has
    // to be the mark they land on — a state that is loud on one screen and a
    // plain word on the next reads as two different states.
    const { container } = showVoucher('v1', [issued({ id: 'v1', inDays: -3 })])

    await waitFor(() => expect(screen.getByText('Expired')).toBeTruthy())
    expect(container.querySelector('svg[data-tone="urgent"]')).toBeTruthy()
  })
})

/**
 * #160 phase 6 (F3): a sale a till made reads "Sold on <till>" on the list itself, not only on
 * the record behind it. The gate's e2e waited for the till's name on this list.
 */
describe('a till sale on the vouchers list', () => {
  const TILL = 'ab'.repeat(32)
  const tillSale = { ...issued({ id: 'till', inDays: 30 }), terminalPubkey: TILL }

  function showListFor(stall: string, transactions: Record<string, unknown>[]) {
    rows.length = 0
    rows.push(...transactions)
    return render(
      <MemoryRouter>
        <IssuedCouponsPage stallPubkey={stall} />
      </MemoryRouter>,
    )
  }

  afterEach(() => localStorage.clear())

  it('names the till that sold it', async () => {
    localStorage.setItem(
      `imani-wallet:terminals:${STALL}`,
      JSON.stringify([{ terminalPubkey: TILL, name: 'Sales counter', role: 'issue-and-redeem', enrolledAt: 1 }]),
    )
    showListFor(STALL, [tillSale, issued({ id: 'own', inDays: 30 })])

    await waitFor(() => expect(screen.getByText(/Sold on Sales counter/)).toBeTruthy())
    // The owner's own sale says nothing about a till.
    expect(screen.getAllByText(/Sold on/)).toHaveLength(1)
  })

  it('says so when the till is no longer in service', async () => {
    localStorage.setItem(
      `imani-wallet:terminals:${STALL}`,
      JSON.stringify([{ terminalPubkey: TILL, name: 'Sales counter', role: 'issue-and-redeem', enrolledAt: 1, revokedAt: 2 }]),
    )
    showListFor(STALL, [tillSale])
    await waitFor(() => expect(screen.getByText(/Sold on Sales counter \(no longer in service\)/)).toBeTruthy())
  })

  // Found by the local gate (E4): on a restored phone the list opens before the login sync has
  // merged the roster, so the till is unknown at first render. The merge must reach the list.
  it('names the till once the roster sync brings its row in', async () => {
    showListFor(STALL, [tillSale])
    await waitFor(() => expect(screen.getByText(/Sold on A terminal no longer listed/)).toBeTruthy())

    const { replaceRoster } = await import('../../lib/terminalRoster')
    act(() => replaceRoster(STALL, [{ terminalPubkey: TILL, name: 'Sales counter', role: 'issue-and-redeem', enrolledAt: 1 }], []))

    await waitFor(() => expect(screen.getByText(/Sold on Sales counter/)).toBeTruthy())
  })
})

describe('claims against one voucher', () => {
  const claimAt = (n: number, extra: Record<string, unknown> = {}) => ({
    ...claim({ id: 'v1', amount: 10 }),
    id: `received:c${n}`,
    timestamp: Date.now() - n * 1000,
    memo: `claim-${n}`,
    ...extra,
  })

  function showClaims(transactions: Record<string, unknown>[], search = '') {
    rows.length = 0
    rows.push(...transactions)
    return render(
      <MemoryRouter initialEntries={[`/merchant/coupon/v1/claims${search}`]}>
        <Routes>
          <Route path="/merchant/coupon/:voucherId/claims" element={<VoucherClaimsPage pubkey={STALL} />} />
          <Route path="/merchant/coupon/:voucherId" element={<p>voucher screen</p>} />
        </Routes>
      </MemoryRouter>,
    )
  }

  it('shows the newest three on the voucher, and links to the rest past three', async () => {
    showVoucher('v1', [issued({ id: 'v1', amount: 1000, inDays: 30 }), ...[1, 2, 3, 4].map((n) => claimAt(n))])
    await waitFor(() => expect(screen.getByText('Recent claims')).toBeTruthy())
    expect(screen.getByText(/claim-1/)).toBeTruthy()
    expect(screen.queryByText(/claim-4/)).toBeNull()
    expect(screen.getByRole('link', { name: /See all claims/ }).getAttribute('href')).toBe('/merchant/coupon/v1/claims')
  })

  it('offers no link at three, and folds a bundle into one row', async () => {
    showVoucher('v1', [
      issued({ id: 'v1', amount: 1000, inDays: 30 }),
      claimAt(1),
      claimAt(2),
      claimAt(3, { bundleId: 'B' }),
      claimAt(4, { bundleId: 'B' }),
    ])
    await waitFor(() => expect(screen.getByText('Recent claims')).toBeTruthy())
    expect(screen.queryByRole('link', { name: /See all claims/ })).toBeNull()
    expect(screen.getByText('2 vouchers')).toBeTruthy()
  })

  it('pages at 21 records, with the page in the URL', async () => {
    showClaims([issued({ id: 'v1', amount: 1000, inDays: 30 }), ...Array.from({ length: 22 }, (_, i) => claimAt(i + 1))], '?page=2')
    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeTruthy())
    expect(screen.getByText(/claim-22/)).toBeTruthy()
    expect(screen.queryByText(/claim-1 /)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Previous/ }))
    await waitFor(() => expect(screen.getByText('Page 1 of 2')).toBeTruthy())
    expect(screen.getAllByText(/claim-\d+/)).toHaveLength(21)
  })

  it('says so on a page past the end and offers the last one', async () => {
    showClaims([issued({ id: 'v1', amount: 1000, inDays: 30 }), claimAt(1)], '?page=5')
    await waitFor(() => expect(screen.getByText(/There is no page 5/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Go to the last page' }))
    await waitFor(() => expect(screen.getByText(/claim-1/)).toBeTruthy())
  })

  it('heads the page with the voucher id, its face value and what has been claimed', async () => {
    showClaims([issued({ id: 'v1', amount: 1000, inDays: 30 }), claim({ id: 'v1', amount: 400 })])
    await waitFor(() => expect(screen.getByText(/outstanding/)).toBeTruthy())
    expect(screen.getByText('v1')).toBeTruthy()
    expect(screen.getByText(/1[\s,]?000/)).toBeTruthy()
    expect(screen.getAllByText(/400/).length).toBeGreaterThan(0)
    expect(screen.getByText(/claimed/, NOT_TITLES)).toBeTruthy()
    expect(screen.getByText(/600\s*outstanding/)).toBeTruthy()
  })

  it('has an empty state and a way back to the voucher', async () => {
    showClaims([issued({ id: 'v1', amount: 1000, inDays: 30 })])
    await waitFor(() => expect(screen.getByText(/No claims yet/)).toBeTruthy())
    expect(screen.getByRole('link', { name: /Voucher/ }).getAttribute('href')).toBe('/merchant/coupon/v1')
  })
})
