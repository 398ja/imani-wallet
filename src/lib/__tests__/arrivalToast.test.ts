import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug 3 as reported: "user valverde also did not get any toast for the last
 * FCFA 4 transaction from simon."
 *
 * The cause was not a broken toast. It was that nothing called one: the only
 * producer of an advance-notice envelope is the atomic-send saga, so a coupon
 * delivered any other way redeemed in silence. These tests pin the new
 * behaviour — settlement announces itself — and the guarantees that make it safe
 * to call from inside the redemption path.
 */

const toasts: { message: unknown; options?: Record<string, unknown> }[] = []
vi.mock('sonner', () => ({
  toast: {
    success: (message: unknown, options?: Record<string, unknown>) => {
      toasts.push({ message, options })
      return 'id'
    },
  },
}))

vi.mock('../../components/ui/IncomingPaymentToast', () => ({
  IncomingPaymentToast: () => null,
  ReceivedPaymentToast: () => null,
}))

/** Inbox writes, captured at the boundary. */
const recorded: Array<Record<string, unknown>> = []
vi.mock('../notifications/inbox', () => ({
  recordNotification: (pubkey: string, item: Record<string, unknown>) => {
    recorded.push({ pubkey, ...item })
    return true
  },
}))

/** What the settings screen says, without standing up localStorage. */
let wanted = true
vi.mock('../notifications/wants', () => ({
  wantsInApp: () => wanted,
}))

const { announceArrival, resetAnnounced } = await import('../arrivalToast')

const VOUCHER = {
  voucher_id: 'v-4-xaf',
  face_value: 4,
  face_unit: 'XAF',
  face_decimals: 0,
  sender_pubkey: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
}

beforeEach(() => {
  resetAnnounced()
  toasts.length = 0
  recorded.length = 0
  wanted = true
})

describe('announcing a coupon that actually arrived', () => {
  it('announces a receipt that no advance notice ever covered', () => {
    announceArrival(VOUCHER)
    expect(toasts).toHaveLength(1)
  })

  it('renders the amount in the sender own unit and decimals', () => {
    announceArrival(VOUCHER)
    // 4 XAF, not 0.04 — XAF is a zero-decimal currency, and the gateway's
    // `face_decimals: 2` default on every currency is the exact trap the
    // retired design spec recorded as §15.9. The row carries its own decimals.
    const props = (toasts[0]!.message as { props: { amount: string } }).props
    expect(props.amount).toContain('4')
    expect(props.amount).not.toContain('0.04')
  })

  /**
   * The real staging row, exactly as stored. Caught by issuing a genuine 4 XAF
   * coupon and reading it back out of IndexedDB: `face_decimals: 2` on a
   * currency that has none. The first version of this toast trusted that field
   * and announced "FCFA 0.04" beside a balance card reading "FCFA 4".
   */
  it('ignores the decimals the gateway stamps on a zero-decimal currency', () => {
    announceArrival({ ...VOUCHER, face_decimals: 2 })

    const props = (toasts[0]!.message as { props: { amount: string } }).props
    expect(props.amount).not.toContain('0.04')
    expect(props.amount).toMatch(/\b4\b/)
  })

  it('still gives a two-decimal currency its decimals', () => {
    // The fix must not flatten EUR: 450 minor units is 4.50, not 450.
    announceArrival({
      ...VOUCHER,
      voucher_id: 'v-eur',
      face_value: 450,
      face_unit: 'EUR',
      face_decimals: 2,
    })

    const props = (toasts[0]!.message as { props: { amount: string } }).props
    expect(props.amount).toContain('4.50')
  })

  it('falls back to the row for a merchant own non-ISO unit', () => {
    // `currencyDecimals` cannot resolve a made-up unit, and Intl throws rather
    // than guessing; the row is the only remaining source.
    announceArrival({
      ...VOUCHER,
      voucher_id: 'v-beans',
      face_value: 7,
      face_unit: 'BEANS',
      face_decimals: 0,
    })

    const props = (toasts[0]!.message as { props: { amount: string } }).props
    expect(props.amount).toContain('7')
  })

  it('announces once per voucher, however many times dm-poll reprocesses it', () => {
    // An SSE reconnect re-queries a window it already saw, so the same gift wrap
    // can reach the redemption path twice. A second toast reads as a second
    // payment.
    announceArrival(VOUCHER)
    announceArrival(VOUCHER)
    announceArrival(VOUCHER)

    expect(toasts).toHaveLength(1)
  })

  it('treats two different vouchers as two payments', () => {
    announceArrival(VOUCHER)
    announceArrival({ ...VOUCHER, voucher_id: 'v-другой' })

    expect(toasts).toHaveLength(2)
  })

  it('still announces a coupon whose sender is unknown', () => {
    // `sender_pubkey` is optional on a redeemed voucher. An arrival from nobody
    // in particular is still the user money.
    announceArrival({ ...VOUCHER, sender_pubkey: undefined })
    expect(toasts).toHaveLength(1)
  })

  /**
   * The safety property that lets this be called from inside `redeem()`. The
   * proofs are already swapped at the mint by then, so an exception here would
   * turn a completed redemption into a reported failure — money taken, coupon
   * reported lost.
   */
  it('never throws, whatever it is handed', () => {
    expect(() => announceArrival(undefined)).not.toThrow()
    expect(() => announceArrival({})).not.toThrow()
    expect(() =>
      announceArrival({ voucher_id: 'x', face_value: Number.NaN, face_unit: undefined }),
    ).not.toThrow()
  })

  it('does not throw when the toast layer itself fails', async () => {
    vi.resetModules()
    vi.doMock('sonner', () => ({
      toast: {
        success: () => {
          throw new Error('no Toaster mounted')
        },
      },
    }))
    const { announceArrival: fragile } = await import('../arrivalToast')
    expect(() => fragile(VOUCHER)).not.toThrow()
  })
})

/**
 * The half that survives the toast.
 *
 * As reported: "B only gets the first notification." The advance-notice drain
 * files an inbox row for "payment on its way"; settlement filed none, so the
 * event that actually moved the money left nothing behind once the six-second
 * toast expired. Two things happened and the bell recorded one.
 */
describe('the inbox row a settled arrival leaves behind', () => {
  const ME = 'a'.repeat(64)

  it('files the arrival in the bell, not just on screen', () => {
    announceArrival(VOUCHER, ME)

    expect(toasts).toHaveLength(1)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ pubkey: ME, type: 'voucher_received' })
  })

  it('keeps its row distinct from the advance notice for the same payment', () => {
    // The two are different statements about one payment and must not collapse:
    // the drain keys on the envelope's notificationId, so this namespaces the
    // voucher id out of that space rather than risking a collision.
    announceArrival(VOUCHER, ME)
    expect(recorded[0]!.id).toBe('arrival:v-4-xaf')
  })

  it('renders the amount in the row the same way as the toast', () => {
    // A bell that disagrees with the toast about how much arrived is worse than
    // no bell: 4 XAF, never 0.04.
    announceArrival({ ...VOUCHER, face_decimals: 2 }, ME)
    expect(String(recorded[0]!.body)).not.toContain('0.04')
    expect(String(recorded[0]!.body)).toMatch(/\b4\b/)
  })

  it('files one row however many times dm-poll reprocesses the coupon', () => {
    announceArrival(VOUCHER, ME)
    announceArrival(VOUCHER, ME)
    expect(recorded).toHaveLength(1)
  })

  it('still toasts without an identity, but files nothing', () => {
    // There is no inbox to write to before a session exists, and a missing
    // pubkey must not cost the user the toast as well.
    announceArrival(VOUCHER)
    expect(toasts).toHaveLength(1)
    expect(recorded).toHaveLength(0)
  })

  it('honours a user who switched coupon-received off', () => {
    // The in-app surfaces ignored the settings screen entirely until now: push
    // was filtered server-side and the toasts never asked.
    wanted = false
    announceArrival(VOUCHER, ME)

    expect(toasts).toHaveLength(0)
    expect(recorded).toHaveLength(0)
  })

  it('does not burn the dedupe key on a suppressed announcement', () => {
    // Switching the preference back on mid-session must not find the coupon
    // already marked as announced, which would silence the real one.
    wanted = false
    announceArrival(VOUCHER, ME)
    wanted = true
    announceArrival(VOUCHER, ME)

    expect(toasts).toHaveLength(1)
  })
})

describe('c2b sender privacy on the arrival toast', () => {
  const STALL = 'a'.repeat(64)
  const props = () => (toasts[0]!.message as { props: { pubkey?: string } }).props

  it('does not name the customer when a stall receives its own voucher (c2b)', () => {
    announceArrival({ ...VOUCHER, voucher_id: 'v-c2b', merchant_id: STALL }, STALL)
    expect(props().pubkey).toBeUndefined()
  })

  it('names the sender of another issuer voucher (c2c)', () => {
    announceArrival({ ...VOUCHER, voucher_id: 'v-c2c', merchant_id: 'b'.repeat(64) }, 'c'.repeat(64))
    expect(props().pubkey).toBe(VOUCHER.sender_pubkey)
  })

  it('names the stall that paid a customer (b2c)', () => {
    const stall = 'b'.repeat(64)
    announceArrival({ ...VOUCHER, voucher_id: 'v-b2c', merchant_id: stall, sender_pubkey: stall }, 'c'.repeat(64))
    expect(props().pubkey).toBe(stall)
  })
})
