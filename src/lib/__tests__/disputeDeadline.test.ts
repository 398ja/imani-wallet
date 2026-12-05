/**
 * @vitest-environment jsdom
 *
 * payment-adapter#353: the stall's dispute deadline, its 3-day reminder, and the evidence pack's
 * client. A deadline only ever comes from an OPEN dispute on the stall's own read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parsePurchaseState } from '../cardPaymentState'
import {
  REMINDER_DAYS,
  deadlineWords,
  disputeDeadline,
  disputeReasonWords,
  openDisputeDeadlines,
} from '../disputeDeadline'
import { evidenceText, fetchEvidencePack, parseEvidencePack, prefillEvidence } from '../disputeEvidence'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-04T12:00:00Z')

function open(dueInMs: number, ref = 'pi_1', reason = 'fraudulent') {
  return parsePurchaseState({
    voucher_id: `v-${ref}`,
    ref,
    paid_minor: 1000,
    refunded_amount_minor: 0,
    disputed: true,
    backed_minor: 0,
    status: 'DISPUTED',
    dispute_reason: reason,
    dispute_due_by: new Date(NOW + dueInMs).toISOString(),
  })!
}

describe('purchase state', () => {
  it('reads the open dispute fields and ignores a malformed date', () => {
    const s = open(5 * DAY)
    expect(s.disputeReason).toBe('fraudulent')
    expect(s.disputeDueBy).toBe(new Date(NOW + 5 * DAY).toISOString())
    const bad = parsePurchaseState({ status: 'DISPUTED', paid_minor: 1, disputed: true, dispute_due_by: 'soon' })!
    expect(bad.disputeDueBy).toBeUndefined()
  })

  it('a closed or holder read carries no deadline', () => {
    const s = parsePurchaseState({ status: 'PAID', paid_minor: 1000 })
    expect(disputeDeadline(s, NOW)).toBeUndefined()
  })
})

describe('deadline', () => {
  it('is calm outside the reminder and urgent inside it', () => {
    expect(disputeDeadline(open(5 * DAY), NOW)).toMatchObject({ daysLeft: 5, urgent: false, overdue: false })
    const soon = disputeDeadline(open(REMINDER_DAYS * DAY), NOW)!
    expect(soon).toMatchObject({ daysLeft: 3, urgent: true })
    expect(deadlineWords(soon)).toBe('3 days left to respond')
  })

  it('says the last day and an overdue deadline plainly', () => {
    expect(deadlineWords(disputeDeadline(open(2 * 60 * 60 * 1000), NOW)!)).toBe('Last day to respond')
    const late = disputeDeadline(open(-DAY), NOW)!
    expect(late).toMatchObject({ overdue: true, urgent: false })
    expect(deadlineWords(late)).toBe('Deadline passed')
  })

  it('lists open disputes soonest first, skipping the rest', () => {
    const list = openDisputeDeadlines(
      [open(9 * DAY, 'pi_late'), parsePurchaseState({ status: 'PAID', paid_minor: 1 })!, open(DAY, 'pi_soon')],
      NOW,
    )
    expect(list.map((d) => d.ref)).toEqual(['pi_soon', 'pi_late'])
    expect(list[0].voucherId).toBe('v-pi_soon')
  })

  it('words the reason, and shows an unknown code as it is', () => {
    expect(disputeReasonWords('product_not_received')).toContain('did not receive')
    expect(disputeReasonWords('new_reason')).toBe('new reason')
    expect(disputeReasonWords(undefined)).toBe('the bank did not say why')
  })
})

describe('evidence pack client', () => {
  const pack = {
    payment_intent_id: 'pi_1',
    dispute_id: 'dp_1',
    reason: 'fraudulent',
    due_by: '2026-12-10T00:00:00Z',
    overdue: false,
    sections: [{ stripe_field: 'uncategorized_text', title: 'Payment', text: 'Paid £10.00' }, { title: 'x' }],
    plain_text: 'DISPUTE EVIDENCE\n',
    gaps: ['Redemption at the stall'],
  }

  afterEach(() => vi.unstubAllGlobals())

  it('parses the pack and drops unreadable sections', () => {
    const p = parseEvidencePack(pack)!
    expect(p.sections).toEqual([{ stripeField: 'uncategorized_text', title: 'Payment', text: 'Paid £10.00' }])
    expect(p.gaps).toEqual(['Redemption at the stall'])
    expect(parseEvidencePack({ plain_text: 'x' })).toBeUndefined()
  })

  it('adds the wallet’s own redemptions, oldest first', () => {
    const p = parseEvidencePack(pack)!
    expect(evidenceText(p, [])).toBe('DISPUTE EVIDENCE\n')
    const text = evidenceText(p, [
      { at: Date.parse('2026-12-03T10:00:00Z'), amountWords: '£4.00' },
      { at: Date.parse('2026-12-02T10:00:00Z'), amountWords: '£6.00' },
    ])
    expect(text).toContain("## Redemptions recorded by this business's own Imani wallet (its records, not the payment service's)")
    expect(text).toContain('2 Dec 2026, 10:00 UTC: £6.00 spent at this business')
    expect(text.indexOf('£6.00')).toBeLessThan(text.indexOf('£4.00'))
  })

  it('reads the pack through merchant-service with the session, and refuses a non-pi reference', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => pack })
    vi.stubGlobal('fetch', fetchMock)
    expect((await fetchEvidencePack('pi_1'))?.disputeId).toBe('dp_1')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/merchant/stripe/payments/pi_1/dispute-evidence',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(await fetchEvidencePack('ch_1')).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a 404 or a network error is no pack, never a throw', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) }))
    expect(await fetchEvidencePack('pi_1')).toBeUndefined()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    expect(await fetchEvidencePack('pi_1')).toBeUndefined()
  })

  it('prefill sends the wallet’s redemptions, newest 50, as ISO time and amount', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ filled: [], kept: [] }) })
    vi.stubGlobal('fetch', fetchMock)
    const many = Array.from({ length: 60 }, (_, i) => ({ at: Date.parse('2026-12-01T00:00:00Z') + i * 60_000, amountWords: '£1.00' }))

    await prefillEvidence('pi_1', many)

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.redemptions).toHaveLength(50)
    expect(body.redemptions[0]).toEqual({ at: new Date(many[59].at).toISOString(), amount: '£1.00' })
    expect(fetchMock.mock.calls[0][1].headers['Content-Type']).toBe('application/json')
  })

  it('prefill: staged, closed (409) and failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ filled: ['uncategorized_text'], kept: [] }) }),
    )
    expect(await prefillEvidence('pi_1')).toEqual({ kind: 'staged', filled: ['uncategorized_text'], kept: [] })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ code: 'DISPUTE_NOT_OPEN', message: 'The dispute is won.' }),
      }),
    )
    expect(await prefillEvidence('pi_1')).toEqual({ kind: 'closed', message: 'The dispute is won.' })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    expect((await prefillEvidence('pi_1')).kind).toBe('failed')
  })
})
