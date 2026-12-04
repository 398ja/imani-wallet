import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The three staging bugs in the incoming-payment toast, as tests.
 *
 * 1. the toast came back for a payment that had already settled,
 * 2. it came back after every page refresh,
 * 3. a real receipt produced no toast at all.
 *
 * (3) is `arrivalToast`/dmPoll and is covered in arrivalToast.test.ts; this file
 * is the drain loop: terminal-state skipping, persistent de-duplication, and the
 * ack that stops the server redelivering.
 */

// The module reads localStorage synchronously on a hot path, and the test env is
// node. A Map-backed stand-in is enough and keeps the assertions about behaviour
// rather than about jsdom.
const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
})

const toasts: { message: unknown; options?: unknown }[] = []
vi.mock('sonner', () => ({
  toast: {
    success: (message: unknown, options?: unknown) => {
      toasts.push({ message, options })
      return 'id'
    },
  },
}))

// The toast body renders a React component; the drain loop only needs it to be
// constructible, and asserting on the element would test React, not this.
vi.mock('../../components/ui/IncomingPaymentToast', () => ({
  IncomingPaymentToast: () => null,
  ReceivedPaymentToast: () => null,
}))

const signedFetch = vi.fn()
vi.mock('../nip98', () => ({ signedFetch: (...args: unknown[]) => signedFetch(...args) }))

const { startIncomingNotifications, stopIncomingNotifications, formatEnvelopeTotal } = await import(
  '../incomingNotifications'
)
const { computeNotificationId } = await import('../incomingNotification')

const SENDER = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const RECIPIENT = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
const SENDER_NPUB = 'npub10000000000000000000000000000000000000000000000000000000'
const RECIPIENT_NPUB = 'npub1zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'

function envelope(overrides: Record<string, unknown> = {}) {
  const deliveryEventId = (overrides.deliveryEventId as string) ?? 'evt-1'
  const now = new Date().toISOString()
  return {
    v: 1,
    kind: 'incoming_payment_notification',
    notificationId: computeNotificationId({
      recipientPubkeyHex: RECIPIENT,
      senderPubkeyHex: SENDER,
      correlationId: deliveryEventId,
      currencyUnit: 'XAF',
    }),
    state: 'pending',
    sender: { pubkeyHex: SENDER, npub: SENDER_NPUB },
    recipient: { pubkeyHex: RECIPIENT, npub: RECIPIENT_NPUB },
    currency: { unit: 'XAF', decimals: 0 },
    total: { minorUnits: 4, display: '4 XAF' },
    parts: [{ partId: 'p1', amount: { minorUnits: 4, display: '4 XAF' }, state: 'pending' }],
    correlation: { deliveryEventId },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

/** One drain returning `envelopes`, then empty. Records ack bodies. */
function respondWith(envelopes: unknown[]) {
  const acked: string[][] = []
  signedFetch.mockImplementation(async (path: string, _method: string, body: unknown) => {
    if (path.endsWith('/ack')) {
      acked.push((body as { notificationIds: string[] }).notificationIds)
      return { ok: true, json: async () => ({ acknowledged: 1 }) }
    }
    return { ok: true, json: async () => ({ envelopes, moreAvailable: false }) }
  })
  return acked
}

/** The boot tick is fired from start() and is not awaited; let it settle. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

beforeEach(async () => {
  stopIncomingNotifications()
  store.clear()
  // The inbox mirrors storage in memory, so clearing the fake localStorage is
  // not enough on its own — without this a row written by one test is still
  // readable in the next.
  const { _resetInboxCacheForTests } = await import('../notifications/inbox')
  _resetInboxCacheForTests()
  toasts.length = 0
  signedFetch.mockReset()
})

describe('the drain loop', () => {
  it('does not announce the licence seller\'s delivery as a payment: the plan has its own notice', async () => {
    vi.stubEnv('VITE_LICENCE_SELLER_PUBKEY', SENDER)
    const acked = respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(0)
    // Acked all the same, so the server stops redelivering it.
    expect(acked[0]).toEqual([envelope().notificationId])
    vi.unstubAllEnvs()
  })

  it('announces the same envelope from anyone else, and when no seller is pinned', async () => {
    vi.stubEnv('VITE_LICENCE_SELLER_PUBKEY', 'a'.repeat(64))
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(toasts).toHaveLength(1)
    vi.unstubAllEnvs()
  })

  it('announces a pending payment once', async () => {
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(1)
  })

  it('acks what it has shown, so the server stops redelivering it', async () => {
    const acked = respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(acked).toHaveLength(1)
    expect(acked[0]).toEqual([envelope().notificationId])
  })

  /**
   * Bug 1 as reported: "I keep getting the toast message, although the amount
   * has already settled." A redeemed envelope is a closed question.
   */
  it('never announces a payment that already settled', async () => {
    const acked = respondWith([envelope({ state: 'redeemed' })])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(0)
    // Still acked: silence alone would leave it on the queue forever.
    expect(acked[0]).toEqual([envelope().notificationId])
  })

  it.each(['failed_terminal', 'expired'])('stays quiet for a %s payment', async (state) => {
    respondWith([envelope({ state })])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(0)
  })

  /**
   * Bug 2 as reported: the toast returned after a refresh. A reload empties
   * every in-memory Set, so the de-duplication has to be persistent — this test
   * is the reason `seen` is in localStorage and not a module-level Set.
   */
  it('does not announce the same payment again after a reload', async () => {
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(toasts).toHaveLength(1)

    // A reload: module state is gone, storage is not. `stop()` clears the
    // in-memory session state exactly as unmounting would.
    stopIncomingNotifications()
    toasts.length = 0

    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(0)
  })

  it('keeps the seen record per account', async () => {
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const keys = [...store.keys()]
    expect(keys).toContain(`imani-wallet:incoming-seen:${RECIPIENT}`)
  })

  it('refuses an envelope addressed to somebody else, and does not ack it', async () => {
    const acked = respondWith([envelope()])
    // Same envelope, different wallet: step 4 of the validator rejects it.
    startIncomingNotifications(
      '1111111111111111111111111111111111111111111111111111111111111111',
    )
    await settle()

    expect(toasts).toHaveLength(0)
    // Deliberately NOT acked — consuming something that failed validation would
    // destroy the evidence of a backend bug.
    expect(acked).toHaveLength(0)
  })

  it('survives a failing ack without losing the toast', async () => {
    signedFetch.mockImplementation(async (path: string) => {
      if (path.endsWith('/ack')) throw new Error('gateway down')
      return { ok: true, json: async () => ({ envelopes: [envelope()], moreAvailable: false }) }
    })
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(1)
  })

  it('survives a localStorage that refuses to write', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {},
    })
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    // Degrades to announcing, which is the right way to fail: the user still
    // learns about their money.
    expect(toasts).toHaveLength(1)

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    })
  })

  // The combination, which is the one that actually resurrects the reported
  // bug and which neither test above covers. The spec reviewer named it: the
  // toast fix rests on the ack AND on localStorage, and if BOTH fail the
  // server keeps redelivering an envelope nothing client-side remembers, so
  // the user is told about the same settled payment on every 10s tick.
  //
  // The in-memory mirror inside createPersistentBoundedSet is what stops it.
  it('announces once per session even when the ack fails AND localStorage is denied', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError: storage is disabled')
      },
      setItem: () => {
        throw new Error('SecurityError: storage is disabled')
      },
      removeItem: () => {},
    })
    // Ack never succeeds, so the server redelivers the same envelope forever.
    const env = envelope()
    signedFetch.mockImplementation(async (path: string) => {
      if (path.endsWith('/ack')) throw new Error('gateway down')
      return { ok: true, json: async () => ({ envelopes: [env], moreAvailable: false }) }
    })

    // A DOM whose visibility events we can fire, to drive extra drain ticks
    // inside ONE session (a restart would legitimately reset the mirror).
    const listeners: Record<string, Array<() => void>> = {}
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (t: string, fn: () => void) => {
        ;(listeners[t] ??= []).push(fn)
      },
      removeEventListener: (t: string, fn: () => void) => {
        listeners[t] = (listeners[t] ?? []).filter((f) => f !== fn)
      },
    })

    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(toasts).toHaveLength(1)

    // Three more drain ticks redelivering the very same notificationId.
    for (let i = 0; i < 3; i++) {
      for (const fn of listeners['visibilitychange'] ?? []) fn()
      await settle()
    }

    expect(
      toasts,
      'a settled payment must be announced once per session even with no ack and no storage',
    ).toHaveLength(1)

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    })
  })
})

/**
 * The gateway pre-formats `total.display` with the decimals it stamped on the
 * send, which is 2 for every currency. Observed on staging against a genuine
 * FCFA 2 payment (notificationId 69046b1b…): the envelope carried
 * `display: "0.02 XAF"` for `minorUnits: 2`.
 *
 * Same defect the settlement toast had, on the other toast.
 */
describe('the amount the advance-notice toast announces', () => {
  const base = {
    currency: { unit: 'XAF', decimals: 0 },
    total: { minorUnits: 2, display: '0.02 XAF' },
  } as unknown as Parameters<typeof formatEnvelopeTotal>[0]

  it('ignores the server string for a zero-decimal currency', () => {
    const shown = formatEnvelopeTotal(base)
    expect(shown).not.toContain('0.02')
    expect(shown).toMatch(/\b2\b/)
  })

  it('keeps the decimals a two-decimal currency really has', () => {
    const eur = {
      currency: { unit: 'EUR', decimals: 2 },
      total: { minorUnits: 250, display: '2.50 EUR' },
    } as unknown as Parameters<typeof formatEnvelopeTotal>[0]

    expect(formatEnvelopeTotal(eur)).toContain('2.50')
  })

  it("uses the envelope's own decimals for a unit Intl cannot place", () => {
    // A merchant's own unit: we have no better answer than theirs, so the
    // envelope's currency.decimals is the fallback.
    //
    // Asserted on the WHOLE string, not toContain('7'). Using the issuance
    // resolver here (fallback 2) renders "0.07 BEANS" — a hundredfold error —
    // and both `toContain('7')` and `not.toContain('7.00')` pass for that, so
    // the obvious assertions could not detect the bug they guard. Mutation
    // testing found this; the loose version was already in the file.
    const beans = {
      currency: { unit: 'BEANS', decimals: 0 },
      total: { minorUnits: 7, display: '7 BEANS' },
    } as unknown as Parameters<typeof formatEnvelopeTotal>[0]

    const shown = formatEnvelopeTotal(beans)
    expect(shown).toBe('7 BEANS')
  })

  it('falls back to the server string when there is no unit at all', () => {
    const none = {
      currency: undefined,
      total: { minorUnits: 5, display: 'whatever the server said' },
    } as unknown as Parameters<typeof formatEnvelopeTotal>[0]

    expect(formatEnvelopeTotal(none)).toBe('whatever the server said')
  })
})

/**
 * A background tab should not keep signing NIP-98 requests.
 *
 * Every tick is a signature, a round trip and a gateway request thread, and a
 * hidden tab has nowhere to show the toast: sonner renders into a document
 * nobody is looking at. Staging logs showed one forgotten client draining 119
 * times in 20 minutes. Nothing is lost by pausing — the envelope stays queued
 * until acked, and focus triggers an immediate catch-up.
 */
describe('a hidden tab', () => {
  let visibility = 'visible'
  const listeners: Record<string, (() => void)[]> = {}

  beforeEach(() => {
    visibility = 'visible'
    for (const k of Object.keys(listeners)) delete listeners[k]
    vi.stubGlobal('document', {
      get visibilityState() {
        return visibility
      },
      addEventListener: (t: string, fn: () => void) => {
        ;(listeners[t] ??= []).push(fn)
      },
      removeEventListener: (t: string, fn: () => void) => {
        listeners[t] = (listeners[t] ?? []).filter((f) => f !== fn)
      },
    })
  })

  it('stops draining while hidden, and catches up when looked at again', async () => {
    // Fake timers BEFORE start(), so the interval start() creates is the one
    // under this test's control. Installing them afterwards leaves the real
    // interval running and advanceTimersByTime moves a clock nothing is on —
    // which makes the assertion pass whether or not the guard exists.
    vi.useFakeTimers()
    respondWith([])
    startIncomingNotifications(RECIPIENT)
    await vi.advanceTimersByTimeAsync(0)

    const afterBoot = signedFetch.mock.calls.length
    expect(afterBoot).toBeGreaterThan(0)

    visibility = 'hidden'
    await vi.advanceTimersByTimeAsync(60_000) // six intervals with nobody watching
    expect(signedFetch.mock.calls.length).toBe(afterBoot)

    // Back on screen: an immediate tick rather than waiting out the interval.
    visibility = 'visible'
    for (const fn of listeners['visibilitychange'] ?? []) fn()
    await vi.advanceTimersByTimeAsync(0)
    expect(signedFetch.mock.calls.length).toBeGreaterThan(afterBoot)

    vi.useRealTimers()
  })

  it('detaches the listener on stop', () => {
    startIncomingNotifications(RECIPIENT)
    expect((listeners['visibilitychange'] ?? []).length).toBe(1)

    // A listener outliving the loop would drain on the next focus after logout,
    // signing for an account that is no longer the user's.
    stopIncomingNotifications()
    expect((listeners['visibilitychange'] ?? []).length).toBe(0)
  })
})

/**
 * The drain loop is the ONLY notification source that works today: push needs
 * a subscription, and this fires the moment a payer commits. If it does not
 * reach the bell, the bell is empty for the case users meet most often.
 */
describe('what the drain loop files under the bell', () => {
  it('keeps a payment the toast has already forgotten', async () => {
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const { listNotifications } = await import('../notifications/inbox')
    const items = listNotifications(RECIPIENT)

    expect(items).toHaveLength(1)
    expect(items[0].title).toBe('Payment on its way')
    // Rendered from the honest minor-unit integer, NOT the gateway's
    // pre-formatted `display` string — the same correction raiseToast makes,
    // which is why this reads FCFA 4 rather than the envelope's "4 XAF".
    //
    // The space is U+00A0: Intl.NumberFormat separates a currency symbol from
    // its amount with a non-breaking space, and asserting on a plain one fails
    // for a string that looks identical in the diff.
    expect(items[0].body).toContain('FCFA\u00a04')
    expect(items[0].readAt).toBeNull()
  })

  it('files it under the recipient, not whoever drained', async () => {
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const { listNotifications } = await import('../notifications/inbox')
    expect(listNotifications(RECIPIENT)).toHaveLength(1)
    expect(listNotifications(SENDER)).toHaveLength(0)
  })

  it('does not add a second line when the server redelivers', async () => {
    // Drain is a non-destructive BROWSE: the same envelope comes back every
    // tick until acked. One event must stay one line.
    const env = envelope()
    respondWith([env])
    startIncomingNotifications(RECIPIENT)
    await settle()
    stopIncomingNotifications()

    respondWith([env])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const { listNotifications } = await import('../notifications/inbox')
    expect(listNotifications(RECIPIENT)).toHaveLength(1)
  })

  it('files nothing for a payment that is already settled', async () => {
    // A terminal envelope has nothing to announce; putting it under the bell
    // would resurrect the staging bug where a days-old payment reappeared.
    respondWith([envelope({ state: 'redeemed' })])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const { listNotifications } = await import('../notifications/inbox')
    expect(listNotifications(RECIPIENT)).toHaveLength(0)
  })
})

describe('one payment in several coupons (#94)', () => {
  const BUNDLE = 'abcdefabcdefabcdefabcdefabcdefab'

  function part(deliveryEventId: string, correlation: Record<string, unknown> = {}) {
    return envelope({
      deliveryEventId,
      notificationId: computeNotificationId({
        recipientPubkeyHex: RECIPIENT,
        senderPubkeyHex: SENDER,
        correlationId: deliveryEventId,
        currencyUnit: 'XAF',
      }),
      total: { minorUnits: 3, display: '3 XAF' },
      parts: [{ partId: deliveryEventId, amount: { minorUnits: 3, display: '3 XAF' }, state: 'pending' }],
      correlation: { deliveryEventId, bundleId: BUNDLE, ...correlation },
    })
  }

  async function inbox() {
    const { listNotifications } = await import('../notifications/inbox')
    return listNotifications(RECIPIENT)
  }

  it('raises one "on its way" toast id and one bell row for both parts', async () => {
    const acked = respondWith([
      part('evt-a', { bundleTotal: 6, bundlePartCount: 2 }),
      part('evt-b', { bundleTotal: 6, bundlePartCount: 2 }),
    ])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const ids = new Set(toasts.map((t) => (t.options as { id: string }).id))
    expect(ids).toEqual(new Set(['pending-bundle-' + BUNDLE]))
    const rows = await inbox()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'pending:bundle:' + BUNDLE, title: 'Payment on its way' })
    expect(rows[0]!.body).toMatch(/6.*\(2 vouchers\)/)
    // Both parts are still acked individually.
    expect(acked.flat()).toHaveLength(2)
  })

  it('headlines what was announced, with the declared total only as "of"', async () => {
    respondWith([part('evt-a', { bundleTotal: 6, bundlePartCount: 2 })])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect((await inbox())[0]!.body).toMatch(/3.* of .*6.* \(2 vouchers\)/)
  })

  it('sums the parts it has seen when the gateway declares nothing', async () => {
    respondWith([part('evt-a'), part('evt-b')])
    startIncomingNotifications(RECIPIENT)
    await settle()

    const rows = await inbox()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.body).toMatch(/6.*\(2 vouchers\)/)
  })

  it('flags a later part whose declaration disagrees, keeping the first', async () => {
    respondWith([
      part('evt-a', { bundleTotal: 6, bundlePartCount: 2 }),
      part('evt-b', { bundleTotal: 600, bundlePartCount: 9 }),
    ])
    startIncomingNotifications(RECIPIENT)
    await settle()
    const body = (await inbox())[0]!.body
    expect(body).toMatch(/\(2 vouchers\)\. Some parts of this payment did not match/)
    expect(body).not.toMatch(/600/)
  })

  it('does not re-toast a redelivered part after a reload', async () => {
    respondWith([part('evt-a', { bundleTotal: 6, bundlePartCount: 2 })])
    startIncomingNotifications(RECIPIENT)
    await settle()
    stopIncomingNotifications()
    toasts.length = 0

    respondWith([part('evt-a', { bundleTotal: 6, bundlePartCount: 2 })])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(toasts).toHaveLength(0)
  })

  it('leaves an envelope with no bundle exactly as before', async () => {
    respondWith([envelope()])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(String((toasts[0]!.options as { id: string }).id)).toMatch(/^pending-(?!bundle)/)
  })
})

describe('c2b sender privacy on the "on its way" toast', () => {
  // RECIPIENT is the stall. A c2b payment is one made with the stall's own voucher,
  // so the envelope's issuer is the recipient.
  const props = () => (toasts[0]!.message as { props: { pubkey?: string; fallbackName?: string } }).props
  const named = (overrides: Record<string, unknown> = {}) =>
    envelope({ sender: { pubkeyHex: SENDER, npub: SENDER_NPUB, displayName: 'Alice' }, ...overrides })

  async function bell() {
    const { listNotifications } = await import('../notifications/inbox')
    return listNotifications(RECIPIENT)
  }

  it('does not name the customer when a stall is paid with its own voucher (c2b)', async () => {
    respondWith([named({ issuerPubkeyHex: RECIPIENT })])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(toasts).toHaveLength(1)
    expect(props().pubkey).toBeUndefined()
    expect(props().fallbackName).toBeUndefined()
    const rows = await bell()
    expect(rows[0]!.body).not.toContain('Alice')
    expect(rows[0]!.body).not.toContain('someone')
  })

  it('matches the issuer case-insensitively, as the arrival toast does', async () => {
    respondWith([named({ issuerPubkeyHex: RECIPIENT.toUpperCase() })])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(props().pubkey).toBeUndefined()
  })

  it('names the sender of another issuer voucher (c2c)', async () => {
    respondWith([named({ issuerPubkeyHex: 'b'.repeat(64) })])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(props().pubkey).toBe(SENDER)
    expect((await bell())[0]!.body).toContain('from Alice')
  })

  it('names the stall that paid a customer (b2c)', async () => {
    respondWith([named({ issuerPubkeyHex: SENDER })])
    startIncomingNotifications(RECIPIENT)
    await settle()
    expect(props().pubkey).toBe(SENDER)
  })

  it('names the sender as before when an older gateway sends no issuer', async () => {
    respondWith([named()])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(props().pubkey).toBe(SENDER)
    expect(props().fallbackName).toBe('Alice')
    expect((await bell())[0]!.body).toContain('from Alice')
  })

  it('does not name the customer on a c2b payment in several coupons', async () => {
    const BUNDLE = 'abcdefabcdefabcdefabcdefabcdefab'
    respondWith([
      named({
        issuerPubkeyHex: RECIPIENT,
        correlation: { deliveryEventId: 'evt-1', bundleId: BUNDLE, bundleTotal: 8, bundlePartCount: 2 },
      }),
    ])
    startIncomingNotifications(RECIPIENT)
    await settle()

    expect(props().pubkey).toBeUndefined()
    expect(props().fallbackName).toBeUndefined()
    const rows = await bell()
    expect(rows[0]!.body).not.toContain('Alice')
    expect(rows[0]!.body).not.toContain('someone')
  })
})
