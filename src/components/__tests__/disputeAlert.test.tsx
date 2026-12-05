/**
 * @vitest-environment jsdom
 *
 * payment-adapter#353: the in-app dispute alert on the dashboard and the evidence panel on the
 * voucher record.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/cardPaymentState', async (orig) => ({
  ...(await orig<typeof import('../../lib/cardPaymentState')>()),
  stallCardPaymentStates: vi.fn(),
}))

import { parsePurchaseState, stallCardPaymentStates } from '../../lib/cardPaymentState'
import { DisputeDeadlineAlert, DisputeEvidencePanel } from '../DisputeAlert'

const DAY = 24 * 60 * 60 * 1000
const STALL = 'a'.repeat(64)

function disputed(dueInMs: number, ref = 'pi_1') {
  return parsePurchaseState({
    voucher_id: `v-${ref}`,
    ref,
    paid_minor: 1000,
    status: 'DISPUTED',
    disputed: true,
    dispute_reason: 'fraudulent',
    dispute_due_by: new Date(Date.now() + dueInMs).toISOString(),
  })!
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('DisputeDeadlineAlert', () => {
  it('shows nothing without open disputes', async () => {
    vi.mocked(stallCardPaymentStates).mockResolvedValue([parsePurchaseState({ status: 'PAID', paid_minor: 1 })!])
    render(
      <MemoryRouter>
        <DisputeDeadlineAlert stallPubkey={STALL} />
      </MemoryRouter>,
    )
    await waitFor(() => expect(stallCardPaymentStates).toHaveBeenCalled())
    expect(screen.queryByTestId('dispute-deadline-alert')).toBeNull()
  })

  it('is calm a week out and urgent inside the 3-day reminder, linking to the voucher', async () => {
    vi.mocked(stallCardPaymentStates).mockResolvedValue([disputed(7 * DAY + 3600_000)])
    const { unmount } = render(
      <MemoryRouter>
        <DisputeDeadlineAlert stallPubkey={STALL} />
      </MemoryRouter>,
    )
    const calm = await screen.findByTestId('dispute-deadline-alert')
    expect(calm.dataset.urgent).toBe('false')
    expect(screen.getByRole('link').getAttribute('href')).toBe('/merchant/coupon/v-pi_1')
    unmount()

    const { __resetCardPaymentStateCache } = await import('../../lib/cardPaymentState')
    __resetCardPaymentStateCache()
    vi.mocked(stallCardPaymentStates).mockResolvedValue([disputed(2 * DAY + 3600_000)])
    render(
      <MemoryRouter>
        <DisputeDeadlineAlert stallPubkey={STALL} />
      </MemoryRouter>,
    )
    expect((await screen.findByTestId('dispute-deadline-alert')).dataset.urgent).toBe('true')
    expect(screen.getByText(/2 days left to respond/)).toBeTruthy()
  })
})

describe('DisputeEvidencePanel', () => {
  it('is absent without an open dispute', () => {
    render(<DisputeEvidencePanel state={parsePurchaseState({ status: 'PAID', paid_minor: 1 })} redemptions={[]} />)
    expect(screen.queryByTestId('dispute-evidence-panel')).toBeNull()
  })

  it('stages the evidence in Stripe and says it is not submitted', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ dispute_id: 'dp_1', filled: ['uncategorized_text', 'refund_policy_disclosure'], kept: [] }),
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<DisputeEvidencePanel state={disputed(5 * DAY)} redemptions={[]} />)
    expect(screen.getByText(/did not make this payment/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add to my Stripe dispute' }))
    expect(await screen.findByText(/not yet submitted/)).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/merchant/stripe/payments/pi_1/dispute-evidence/prefill',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('downloads the pack with the wallet’s redemptions and lists its gaps', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          payment_intent_id: 'pi_1',
          plain_text: 'PACK\n',
          sections: [],
          gaps: ['Signed receipt'],
          overdue: false,
        }),
      }),
    )
    let saved: Blob | undefined
    vi.stubGlobal('URL', { ...URL, createObjectURL: (b: Blob) => ((saved = b), 'blob:x'), revokeObjectURL: () => {} })
    render(
      <DisputeEvidencePanel state={disputed(5 * DAY)} redemptions={[{ at: Date.now(), amountWords: '£10.00' }]} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Download evidence' }))
    expect(await screen.findByText('Signed receipt')).toBeTruthy()
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(saved!)
    })
    expect(text).toContain('£10.00 spent at this business')
  })

  it('offers no actions once the deadline has passed', () => {
    render(<DisputeEvidencePanel state={disputed(-DAY)} redemptions={[]} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(/no longer accepts evidence/)).toBeTruthy()
  })
})
