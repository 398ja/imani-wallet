/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * A coupon whose DM hit a transient relay failure is delivered on retry, not held.
 *
 * Market day at 200 customers, 2026-11-30: at the ramp peak the gateway's relay
 * connection dropped ("closed before OK"), seven `/api/v1/dm/tokens/send` calls
 * answered 502 (TokenDmController relay_publish_failed), and seven minted coupons
 * never reached their customers. The Sell flow made ONE attempt and threw "issued
 * but could not be delivered". A 502/503/504 here means the gift wrap is not on the
 * wire (gateway-customer#6 contract), and nothing was committed, so sending again is
 * safe; a duplicate wrap carries the same proofs and the receiver dedupes them.
 */

const calls: string[] = []
let dmFailures: number[] = []

vi.mock('../nip98', () => ({
  signedFetch: async (path: string) => {
    calls.push(path)
    if (path === '/api/v1/portal/vouchers') {
      return {
        ok: true,
        status: 201,
        json: async () => ({
          items: [{ voucher_id: 'v1', status: 'ISSUED', face_value_minor: 500, currency: 'EUR', expires_at: '2030-03-17T17:46:40Z', token: 'cashu-v1' }],
        }),
        text: async () => '',
      }
    }
    if (path === '/api/v1/dm/tokens/send') {
      const status = dmFailures.shift()
      if (status) return { ok: false, status, json: async () => ({}), text: async () => '' }
      return { ok: true, status: 200, json: async () => ({ event_id: 'e1' }), text: async () => '' }
    }
    if (path.startsWith('/api/v1/wallet/vouchers/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ voucher_id: 'v1', status: 'ISSUED', face_value: 500, currency: 'EUR', expires_at: '2030-03-17T17:46:40Z', token: 'cashu-v1' }),
        text: async () => '',
      }
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '' }
  },
}))

vi.mock('../wallet', () => ({
  getWallet: () => ({ addTransaction: async () => {} }),
  notifyWalletChanged: () => {},
}))

vi.mock('../relay', () => ({ INTERNAL_RELAY_URL: 'ws://relay.test' }))

vi.mock('../nap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nap')>()),
  getSigner: () => ({
    pubkey: 'a'.repeat(64),
    withPrivkey: <T,>(borrow: (key: Uint8Array) => T): T => borrow(new Uint8Array(32).fill(7)),
  }),
}))

const { issueAndDeliver, DELIVER_RETRY_DELAYS_MS } = await import('../issue')
const { ownerActor } = await import('../actor')

const params = {
  faceValueMinor: 500,
  currency: 'EUR',
  expiryDays: 30,
  recipientPubkey: 'b'.repeat(64),
  actor: ownerActor('a'.repeat(64))!,
}

const dmCalls = () => calls.filter((c) => c === '/api/v1/dm/tokens/send').length

beforeEach(() => {
  calls.length = 0
  dmFailures = []
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 50 })
})

describe('delivering a minted coupon', () => {
  it.each([502, 503, 504])('retries a %i and delivers', async (status) => {
    dmFailures = [status, status]
    await expect(issueAndDeliver(params)).resolves.toBeTruthy()
    expect(dmCalls()).toBe(3)
  })

  it('gives up after the retries and says the coupon is held', async () => {
    dmFailures = Array(DELIVER_RETRY_DELAYS_MS.length + 1).fill(502)
    await expect(issueAndDeliver(params)).rejects.toThrow(/held under voucher v1/)
    expect(dmCalls()).toBe(DELIVER_RETRY_DELAYS_MS.length + 1)
  }, 15_000)

  it('does not retry a 4xx, which will not change', async () => {
    dmFailures = [400]
    await expect(issueAndDeliver(params)).rejects.toThrow()
    expect(dmCalls()).toBe(1)
  })
})
