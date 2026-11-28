/**
 * @vitest-environment jsdom
 *
 * The stall's badges on its profile and stall page: open or closed (a dot with words), how it takes
 * online payments (Stripe or PayPal, with the mark), its online shop and gifting page (links), and
 * its currency. Each only when true; nothing guessed when the portal cannot say.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'

const status = vi.hoisted(() => ({ value: { status: 'open', sellsByCard: true } as { status: string; sellsByCard: boolean } }))
vi.mock('../../lib/merchantStatus', async (orig) => ({
  ...(await orig<typeof import('../../lib/merchantStatus')>()),
  fetchStallStatus: async () => status.value,
}))
const gifting = vi.hoisted(() => ({ url: 'https://gifting.example/shop/rosa' as string | null }))
vi.mock('../../lib/giftingPage', () => ({ giftingPageUrl: (nip05?: string) => (nip05 ? gifting.url : null) }))

import { StallBadges } from '../StallBadges'
import type { MerchantProfile } from '../../lib/merchant'

const STALL = 'b'.repeat(64)
const record = (over: Partial<MerchantProfile> = {}): MerchantProfile => ({
  pubkey: STALL,
  active: true,
  categories: [],
  issuanceCurrency: 'gbp',
  voucherValidityDays: 365,
  updatedAt: 0,
  acceptsCards: true,
  ...over,
})
const shop = { url: 'https://rosa.example', redeemKey: 'c'.repeat(64), platform: 'woocommerce', since: 1 } as MerchantProfile['onlineShop']

beforeEach(() => {
  status.value = { status: 'open', sellsByCard: true }
  gifting.url = 'https://gifting.example/shop/rosa'
})
afterEach(cleanup)

describe('StallBadges', () => {
  it('shows every badge for a stall offering everything, in order, each in words', async () => {
    render(<StallBadges pubkey={STALL} record={record({ onlineShop: shop })} nip05="rosa@example.com" />)
    const list = await screen.findByRole('list', { name: 'About this stall' })
    await waitFor(() => expect(within(list).getByTestId('badge-status')).toBeTruthy())
    const items = within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))
    expect(items).toEqual(['badge-status', 'badge-payments', 'badge-shop', 'badge-gifting', 'badge-currency'])
    expect(screen.getByTestId('badge-status').textContent).toBe('Open for business')
    expect(screen.getByTestId('badge-payments').textContent).toBe('Takes online payments through Stripe')
    expect(screen.getByTestId('badge-payments').querySelector('[data-testid="logo-stripe"]')).toBeTruthy()
    expect(screen.getByTestId('badge-currency').textContent).toBe('Vouchers in GBP')
  })

  it('the open dot is green, the closed dot red, and both say so in words', async () => {
    render(<StallBadges pubkey={STALL} record={record()} />)
    const open = await screen.findByTestId('badge-status')
    expect(open.querySelector('.bg-green-500')).toBeTruthy()
    cleanup()
    status.value = { status: 'closed', sellsByCard: false }
    render(<StallBadges pubkey={STALL} record={record()} />)
    const closed = await screen.findByTestId('badge-status')
    expect(closed.textContent).toBe('Closed for business')
    expect(closed.querySelector('.bg-red-500')).toBeTruthy()
  })

  it.each(['unknown', 'customer'])('draws no dot when the portal answers %s', async (s) => {
    status.value = { status: s, sellsByCard: false }
    render(<StallBadges pubkey={STALL} record={record()} />)
    await screen.findByTestId('badge-currency')
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByTestId('badge-status')).toBeNull()
  })

  it('names PayPal, with its mark, for a PayPal stall', async () => {
    render(<StallBadges pubkey={STALL} record={record({ cardProcessor: 'paypal' })} />)
    const badge = await screen.findByTestId('badge-payments')
    expect(badge.textContent).toBe('Takes online payments through PayPal')
    expect(badge.querySelector('[data-testid="logo-paypal"]')).toBeTruthy()
  })

  it('no payments or gifting badge while online payments are off, or sales are closed', async () => {
    render(<StallBadges pubkey={STALL} record={record({ acceptsCards: false })} nip05="rosa@example.com" />)
    await screen.findByTestId('badge-currency')
    expect(screen.queryByTestId('badge-payments')).toBeNull()
    expect(screen.queryByTestId('badge-gifting')).toBeNull()
    cleanup()
    render(<StallBadges pubkey={STALL} record={record({ salesClosed: true })} nip05="rosa@example.com" />)
    await screen.findByTestId('badge-currency')
    expect(screen.queryByTestId('badge-payments')).toBeNull()
    expect(screen.queryByTestId('badge-gifting')).toBeNull()
  })

  it('the shop and gifting badges open their pages in a new tab', async () => {
    render(<StallBadges pubkey={STALL} record={record({ onlineShop: shop })} nip05="rosa@example.com" />)
    const shopLink = await screen.findByRole('link', { name: /Online shop/ })
    expect(shopLink.getAttribute('href')).toBe('https://rosa.example')
    expect(shopLink.getAttribute('target')).toBe('_blank')
    expect(shopLink.getAttribute('rel')).toContain('noopener')
    const giftLink = screen.getByRole('link', { name: /Gifting page/ })
    expect(giftLink.getAttribute('href')).toBe('https://gifting.example/shop/rosa')
  })

  it('no shop badge without a shop, no gifting badge without a handle or gifting site', async () => {
    render(<StallBadges pubkey={STALL} record={record()} />)
    await screen.findByTestId('badge-payments')
    expect(screen.queryByTestId('badge-shop')).toBeNull()
    expect(screen.queryByTestId('badge-gifting')).toBeNull()
    cleanup()
    gifting.url = null
    render(<StallBadges pubkey={STALL} record={record()} nip05="rosa@example.com" />)
    await screen.findByTestId('badge-payments')
    expect(screen.queryByTestId('badge-gifting')).toBeNull()
  })

  it('renders nothing for an unreadable record and an unknown status', async () => {
    status.value = { status: 'unknown', sellsByCard: false }
    const { container } = render(<StallBadges pubkey={STALL} record={null} />)
    await new Promise((r) => setTimeout(r, 0))
    expect(container.textContent).toBe('')
  })
})
