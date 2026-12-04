/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

/**
 * Card payments screen, monthly payments side: the OAuth route only when nothing is connected,
 * Open Stripe for an OAuth account, Stop blocked while plans run, and the switch gated on
 * eligibility with disclosure and terms before anything is published.
 */
const m = vi.hoisted(() => ({
  status: vi.fn(),
  refresh: vi.fn(),
  publish: vi.fn(),
  sign: vi.fn(),
  summary: vi.fn(),
  saveSettings: vi.fn(),
  readSettings: vi.fn(),
  oauth: vi.fn(),
  connect: vi.fn(),
}))
vi.mock('../../lib/stripeAccount', async (orig) => ({
  ...(await orig<typeof import('../../lib/stripeAccount')>()),
  fetchStripeStatus: m.status,
  refreshStripe: m.refresh,
  startStripeOAuth: m.oauth,
  connectStripe: m.connect,
}))
vi.mock('../../lib/instalments', async (orig) => ({
  ...(await orig<typeof import('../../lib/instalments')>()),
  fetchStallInstalmentSummary: m.summary,
  saveStallInstalmentSettings: m.saveSettings,
  fetchStallInstalmentSettings: m.readSettings,
}))
const pp = vi.hoisted(() => ({ status: vi.fn() }))
vi.mock('../../lib/paypalAccount', async (orig) => ({
  ...(await orig<typeof import('../../lib/paypalAccount')>()),
  fetchPaypalStatus: pp.status,
  refreshPaypal: pp.status,
}))
vi.mock('../../lib/nap', () => ({ getSigner: () => ({ signEvent: m.sign }) }))
vi.mock('../../lib/relay', () => ({ publish: m.publish }))
vi.mock('../../components/CardSalesSection', () => ({ CardSalesSection: () => null }))
vi.mock('../../components/GiftingPageSection', () => ({ GiftingPageSection: () => null }))

import { PaymentsSettingsPage } from '../PaymentsSettingsPage'
import { disconnected, type StripeAccountStatus } from '../../lib/stripeAccount'
import type { MerchantProfile } from '../../lib/merchant'

const merchant: MerchantProfile = {
  pubkey: 'ab'.repeat(32),
  active: true,
  categories: [],
  issuanceCurrency: 'gbp',
  voucherValidityDays: 365,
  updatedAt: 0,
  acceptsCards: true,
}

const liveStatus = (extra: Partial<StripeAccountStatus> = {}): StripeAccountStatus => ({
  ...disconnected(),
  status: 'active',
  chargesEnabled: true,
  defaultCurrency: 'gbp',
  connectionType: 'CREATED',
  instalmentsEligible: true,
  instalmentsEligibilityKnown: true,
  ...extra,
})

function open(status: StripeAccountStatus, record: MerchantProfile = merchant) {
  m.status.mockResolvedValue({ kind: 'ok', status })
  const onSaved = vi.fn()
  render(
    <MemoryRouter initialEntries={['/settings/payments']}>
      <PaymentsSettingsPage merchant={record} onSaved={onSaved} />
    </MemoryRouter>,
  )
  return onSaved
}

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.sign.mockImplementation(async (e: object) => ({ ...e, created_at: 1, id: 'x', sig: 'y', pubkey: merchant.pubkey }))
  m.publish.mockResolvedValue({ ok: 1 })
  m.summary.mockResolvedValue({ kind: 'ok', value: { activePlans: 7, monthlyTotals: [{ currency: 'gbp', amountMinor: 34000 }] } })
  m.saveSettings.mockImplementation(async (s: { enabled: boolean }) => ({ kind: 'ok', value: { enabled: s.enabled, intervals: ['month'] } }))
  m.readSettings.mockResolvedValue({ enabled: true, intervals: ['month'] })
  localStorage.clear()
})
afterEach(cleanup)

describe('PaymentsSettingsPage monthly payments', () => {
  // One route: the stall's own account. Imani no longer offers to create one (Stripe's page does).
  it('offers only Connect your Stripe account, with the create-on-Stripe hint, and only when nothing is connected', async () => {
    open(disconnected())
    const connect = await screen.findByRole('button', { name: /Connect to Stripe/ })
    expect(connect.textContent?.trim()).toBe('Connect to Stripe')
    expect(connect.querySelector('[data-testid="logo-stripe"]')?.getAttribute('fill')).toBe('currentColor')
    expect(screen.queryByRole('button', { name: /Create a Stripe account/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /I already have a Stripe account/ })).toBeNull()
    const hint = document.getElementById(connect.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toBe('No Stripe account? You can create one on the next screen.')
    cleanup()
    open(liveStatus())
    await screen.findByText('Taking online payments')
    expect(screen.queryByRole('button', { name: /Connect to Stripe/ })).toBeNull()
  })

  it('Connect goes to Stripe’s consent page, never to hosted onboarding', async () => {
    m.oauth.mockResolvedValue({ kind: 'ok', authorizeUrl: 'https://connect.stripe.com/oauth/authorize?x=1' })
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, set href(v: string) { assign(v) } } })
    try {
      open(disconnected())
      fireEvent.click(await screen.findByRole('button', { name: /Connect to Stripe/ }))
      await waitFor(() => expect(assign).toHaveBeenCalledWith('https://connect.stripe.com/oauth/authorize?x=1'))
      expect(m.connect).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original })
    }
  })

  it('a deployment without OAuth falls back to hosted onboarding in the same tap', async () => {
    m.oauth.mockResolvedValue({ kind: 'refused', reason: 'off', code: 'OAUTH_DISABLED' })
    m.connect.mockResolvedValue({ kind: 'error', reason: 'stop here' })
    open(disconnected())
    fireEvent.click(await screen.findByRole('button', { name: /Connect to Stripe/ }))
    await waitFor(() => expect(m.connect).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('stop here')).toBeTruthy()
    // The next tap goes straight there, without asking for OAuth again.
    fireEvent.click(screen.getByRole('button', { name: /Connect to Stripe/ }))
    await waitFor(() => expect(m.connect).toHaveBeenCalledTimes(2))
    expect(m.oauth).toHaveBeenCalledTimes(1)
  })

  it('a stall with an account Imani created still gets Finish setting up', async () => {
    open(liveStatus({ status: 'pending', chargesEnabled: false, connectionType: 'CREATED' }))
    expect(await screen.findByRole('button', { name: /Finish setting up/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Connect to Stripe/ })).toBeNull()
  })

  it('an OAuth account not live gets Open Stripe, not Finish setting up', async () => {
    open(liveStatus({ status: 'pending', chargesEnabled: false, connectionType: 'OAUTH' }))
    const link = await screen.findByRole('link', { name: /Open Stripe/ })
    expect(link.getAttribute('href')).toBe('https://dashboard.stripe.com/')
    expect(screen.queryByRole('button', { name: /Finish setting up/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy()
  })

  it('disables Stop while plans run, with the reason described', async () => {
    open(liveStatus({ activePlans: true }))
    const stop = (await screen.findByRole('button', { name: 'Stop taking online payments' })) as HTMLButtonElement
    expect(stop.disabled).toBe(true)
    const reason = document.getElementById(stop.getAttribute('aria-describedby') ?? '')
    expect(reason?.textContent).toContain('You have monthly payments running.')
  })

  it('disables the switch when the account is not eligible', async () => {
    open(liveStatus({ instalmentsEligible: false }))
    expect(await screen.findByText(/setup means monthly payments aren/)).toBeTruthy()
    expect((screen.getByRole('switch') as HTMLInputElement).disabled).toBe(true)
  })

  // Review regression: reconcileInstalmentOffer withdraws the offer from a stall without cards, so
  // the switch must not let one opt in there (it would be published, then withdrawn on next read).
  it.each([
    ['cards are not offered', { ...merchant, acceptsCards: false }],
    ['sales are closed', { ...merchant, salesClosed: true }],
  ])('disables the switch when %s, even on an eligible live account', async (_why, record) => {
    open(liveStatus(), record as MerchantProfile)
    expect(await screen.findByText('Monthly payments are available.')).toBeTruthy()
    expect((screen.getByRole('switch') as HTMLInputElement).disabled).toBe(true)
  })

  // Merge regression (PayPal on main): monthly payments are Stripe only. A PayPal stall sees no switch, no
  // two-route connect, and a published offer it somehow carries is withdrawn on the first read.
  it('a PayPal stall gets no monthly payments, and a stray offer is withdrawn', async () => {
    const record: MerchantProfile = { ...merchant, cardProcessor: 'paypal', acceptsInstalments: true }
    m.status.mockResolvedValue({ kind: 'ok', status: disconnected() })
    pp.status.mockResolvedValue({ kind: 'ok', status: liveStatus({ instalmentsEligible: undefined, activePlans: undefined }) })
    const onSaved = vi.fn()
    render(
      <MemoryRouter initialEntries={['/settings/payments']}>
        <PaymentsSettingsPage merchant={record} onSaved={onSaved} paypal />
      </MemoryRouter>,
    )
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(onSaved.mock.calls.at(-1)?.[0].acceptsInstalments).toBe(false)
    expect(onSaved.mock.calls.at(-1)?.[0].acceptsCards).toBe(true)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByTestId('monthly-eligibility')).toBeNull()
  })

  it('says it could not check when eligibility is unknown', async () => {
    open(liveStatus({ instalmentsEligible: false, instalmentsEligibilityKnown: false }))
    expect(await screen.findByText(/We couldn.t check your account yet/)).toBeTruthy()
  })

  it('needs the disclosure and the terms before publishing', async () => {
    const onSaved = open(liveStatus())
    const sw = (await screen.findByRole('switch')) as HTMLInputElement
    expect(sw.checked).toBe(false)
    fireEvent.click(sw)
    expect(screen.getByText(/You pay Stripe.s fees, not Imani/)).toBeTruthy()
    const turnOn = screen.getByRole('button', { name: 'Turn on monthly payments' }) as HTMLButtonElement
    expect(turnOn.disabled).toBe(true)
    expect(m.publish).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText(/accept the monthly payments terms/))
    fireEvent.click(turnOn)
    await waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    const content = JSON.parse(m.sign.mock.calls[0][0].content)
    expect(content.acceptsInstalments).toBe(true)
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ acceptsInstalments: true }))
  })

  it('shows the summary when the offer is on, and withdraws it on an ineligible read in one publish', async () => {
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    expect(await screen.findByText(/7 people pay you monthly, £340(\.00)? a month/)).toBeTruthy()
    cleanup()
    m.publish.mockClear()
    open(liveStatus({ chargesEnabled: false, status: 'pending' }), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    const content = JSON.parse(m.sign.mock.calls.at(-1)![0].content)
    expect(content.acceptsCards).toBeUndefined()
    expect(content.acceptsInstalments).toBeUndefined()
  })

  // The staging e2e found plans starting on a stall that never switched them on: the switch was only
  // published. Turning on now saves it where plan start enforces it, BEFORE publishing.
  it('turning on saves the enforced setting first, then publishes', async () => {
    open(liveStatus())
    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(screen.getByLabelText(/accept the monthly payments terms/))
    fireEvent.click(screen.getByRole('button', { name: 'Turn on monthly payments' }))
    await waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    // Untouched tick boxes send no frequencies: the server keeps the stall's (monthly for a new one).
    expect(m.saveSettings).toHaveBeenCalledWith({ enabled: true })
    expect(m.saveSettings.mock.invocationCallOrder[0]).toBeLessThan(m.publish.mock.invocationCallOrder[0])
  })

  // If the enforced save fails, "Pay monthly" must not be shown for plans that would be refused.
  it('a failed save on turning on publishes nothing and says why', async () => {
    m.saveSettings.mockResolvedValue({ kind: 'error', reason: 'Could not reach the payment service. Nothing was changed. Try again.' })
    const onSaved = open(liveStatus())
    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(screen.getByLabelText(/accept the monthly payments terms/))
    fireEvent.click(screen.getByRole('button', { name: 'Turn on monthly payments' }))
    expect(await screen.findByText(/Could not reach the payment service/)).toBeTruthy()
    expect(m.publish).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalledWith(expect.objectContaining({ acceptsInstalments: true }))
  })

  // Turning off still hides the tab if the save fails, and says the switch-off must be retried.
  it('turning off publishes even if the save fails, and says so', async () => {
    m.saveSettings.mockResolvedValue({ kind: 'error', reason: 'Try again.' })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    const sw = (await screen.findByRole('switch')) as HTMLInputElement
    await waitFor(() => expect(sw.checked).toBe(true))
    fireEvent.click(sw)
    await waitFor(() => expect(m.publish).toHaveBeenCalled())
    expect(m.saveSettings).toHaveBeenCalledWith({ enabled: false })
    expect(await screen.findByText(/could not be switched off everywhere/)).toBeTruthy()
  })

  // A stall that opted in before the switch was enforced is carried over on its next visit...
  it('carries over an opt-in published before the switch was enforced', async () => {
    m.readSettings.mockResolvedValue({ enabled: false, intervals: [] })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(m.saveSettings).toHaveBeenCalledWith({ enabled: true }))
    expect(m.publish).not.toHaveBeenCalled()
  })

  // ...but never when the read failed, nor when the offer is being withdrawn on that same read.
  it('does not carry over on an unreadable answer, nor while withdrawing', async () => {
    m.readSettings.mockResolvedValue(null)
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await screen.findByRole('switch')
    await new Promise((r) => setTimeout(r, 20))
    expect(m.saveSettings).not.toHaveBeenCalled()
    cleanup()

    m.readSettings.mockResolvedValue({ enabled: false, intervals: [] })
    open(liveStatus({ instalmentsEligible: false }), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    expect(m.saveSettings).toHaveBeenCalledWith({ enabled: false })
    expect(m.saveSettings).not.toHaveBeenCalledWith({ enabled: true })
  })

  // A stall that switched off (saved), whose publish then failed, still shows the old offer: the
  // explicit opt-out stands, it is not "carried over" back on, and the record catches up (staging
  // e2e: buyers otherwise kept a Pay monthly tab every start of which was refused NOT_OFFERED).
  it('never turns back on a stall that saved itself off, and withdraws the stale offer', async () => {
    m.readSettings.mockResolvedValue({ enabled: false, intervals: ['month'] })
    const onSaved = open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await screen.findByRole('switch')
    await waitFor(() => expect(m.publish).toHaveBeenCalledTimes(1))
    expect(JSON.parse(m.sign.mock.calls.at(-1)![0].content).acceptsInstalments).toBeUndefined()
    expect(onSaved).toHaveBeenLastCalledWith(expect.objectContaining({ acceptsInstalments: false }))
    expect(m.saveSettings).not.toHaveBeenCalled()
    expect(await screen.findByText('Monthly payments are off. Plans already running carry on.')).toBeTruthy()
  })

  it('a saved-on stall keeps its published offer, nothing published', async () => {
    m.readSettings.mockResolvedValue({ enabled: true, intervals: ['month'] })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await screen.findByRole('switch')
    await waitFor(() => expect(m.readSettings).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))
    expect(m.publish).not.toHaveBeenCalled()
    expect(m.saveSettings).not.toHaveBeenCalled()
  })
})

describe('PaymentsSettingsPage, how often customers can pay', () => {
  const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement

  it('ticks the saved frequencies, and saves a change at once while on', async () => {
    m.readSettings.mockResolvedValue({ enabled: true, intervals: ['month', 'year'] })
    m.saveSettings.mockImplementation(async (s: { intervals?: string[] }) => ({ kind: 'ok', value: { enabled: true, intervals: s.intervals } }))
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(box('Yearly').checked).toBe(true))
    expect(box('Monthly').checked).toBe(true)
    expect(box('Weekly').checked).toBe(false)

    fireEvent.click(box('Weekly'))
    await waitFor(() => expect(m.saveSettings).toHaveBeenCalledWith({ enabled: true, intervals: ['week', 'month', 'year'] }))
    expect(await screen.findByText('Shoppers can now pay you weekly, monthly or yearly.')).toBeTruthy()
  })

  it('puts the box back when the save fails', async () => {
    m.saveSettings.mockResolvedValue({ kind: 'error', reason: 'Your payment settings could not be saved. Try again.' })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await screen.findByTestId('instalment-intervals')
    fireEvent.click(box('Weekly'))
    expect(await screen.findByText('Your payment settings could not be saved. Try again.')).toBeTruthy()
    expect(box('Weekly').checked).toBe(false)
    expect(box('Monthly').checked).toBe(true)
  })

  // Staging regression: the save landed but its answer was lost. The screen asks what is in force
  // instead of putting back a box the server already took away.
  it('a lost answer to a save that landed shows the saved choice, not an error', async () => {
    m.readSettings.mockResolvedValue({ enabled: true, intervals: ['week', 'month'] })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(box('Weekly').checked).toBe(true))
    m.saveSettings.mockResolvedValue({ kind: 'error', reason: 'Could not reach the payment service. Nothing was changed. Try again.' })
    m.readSettings.mockResolvedValue({ enabled: true, intervals: ['month'] })
    fireEvent.click(box('Weekly'))
    expect(await screen.findByText('Shoppers can now pay you monthly.')).toBeTruthy()
    expect(box('Weekly').checked).toBe(false)
    expect(screen.queryByText(/Could not reach/)).toBeNull()
  })

  it('a failed save that did not land shows what is in force, with the error', async () => {
    m.readSettings.mockResolvedValue({ enabled: true, intervals: ['week', 'month'] })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(box('Weekly').checked).toBe(true))
    m.saveSettings.mockResolvedValue({ kind: 'error', reason: 'Could not reach the payment service. Nothing was changed. Try again.' })
    fireEvent.click(box('Weekly'))
    expect(await screen.findByText(/Could not reach the payment service/)).toBeTruthy()
    expect(box('Weekly').checked).toBe(true)
  })

  it('the Stop reason names regular payments for a stall offering weekly', async () => {
    m.readSettings.mockResolvedValue({ enabled: true, intervals: ['week'] })
    open(liveStatus({ activePlans: true }), { ...merchant, acceptsInstalments: true })
    await waitFor(() => expect(screen.getByText(/You have regular payments running/)).toBeTruthy())
  })

  it('the last frequency cannot be unticked, and says why', async () => {
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    await screen.findByTestId('instalment-intervals')
    const monthly = box('Monthly')
    expect(monthly.disabled).toBe(true)
    expect(document.getElementById(monthly.getAttribute('aria-describedby') ?? '')?.textContent).toContain('turn the switch off')
    expect(document.querySelectorAll('#instalment-intervals-last').length).toBe(1)
  })

  it('while setting up, ticks are kept and sent with Turn on, not saved one by one', async () => {
    m.saveSettings.mockImplementation(async (s: { enabled: boolean; intervals?: string[] }) => ({
      kind: 'ok',
      value: { enabled: s.enabled, intervals: s.intervals ?? ['month'] },
    }))
    open(liveStatus())
    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(box('Weekly'))
    fireEvent.click(box('Monthly'))
    expect(m.saveSettings).not.toHaveBeenCalled()
    // Not yet on: the hint asks for a choice rather than talking about the switch.
    expect(screen.getByText('Choose at least one.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Turn on regular payments' })).toBeTruthy()
    fireEvent.click(screen.getByLabelText(/accept the/))
    fireEvent.click(screen.getByRole('button', { name: 'Turn on regular payments' }))
    await waitFor(() => expect(m.saveSettings).toHaveBeenCalledWith({ enabled: true, intervals: ['week'] }))
  })

  // Review regression: a tick made before the saved choice was read must survive the read.
  it('a slow settings read never overwrites a box the stall already ticked', async () => {
    let land: (v: unknown) => void = () => {}
    m.readSettings.mockReturnValue(new Promise((r) => (land = r)))
    open(liveStatus())
    fireEvent.click(await screen.findByRole('switch'))
    fireEvent.click(box('Yearly'))
    land({ enabled: false, intervals: ['week'] })
    await new Promise((r) => setTimeout(r, 0))
    expect(box('Yearly').checked).toBe(true)
    expect(box('Monthly').checked).toBe(true)
    expect(box('Weekly').checked).toBe(false)
  })

  it('the summary names each interval and never adds them together', async () => {
    m.summary.mockResolvedValue({
      kind: 'ok',
      value: {
        activePlans: 2,
        monthlyTotals: [{ currency: 'gbp', amountMinor: 4000 }],
        totals: [
          { currency: 'gbp', interval: 'month', amountMinor: 4000 },
          { currency: 'gbp', interval: 'week', amountMinor: 1000 },
        ],
      },
    })
    open(liveStatus(), { ...merchant, acceptsInstalments: true })
    expect(await screen.findByText('2 people pay you regularly, £40 a month + £10 a week')).toBeTruthy()
  })
})
