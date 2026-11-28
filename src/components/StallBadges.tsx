import { useEffect, useState } from 'react'
import { Gift, ShoppingBag } from 'lucide-react'

import { ProcessorLogo } from './ProcessorLogo'
import { giftingPageUrl } from '../lib/giftingPage'
import { fetchStallStatus, type OpenStatus } from '../lib/merchantStatus'
import { processorName } from '../lib/cardProcessor'
import type { MerchantProfile } from '../lib/merchant'

/**
 * What a stall offers, at a glance, under its name: open or closed, how it takes online payments,
 * its online shop, its gifting page, and the currency its vouchers are in.
 *
 * One quiet row of capsules rather than a list of fields. Each badge is there only when it is
 * true, so a stall that offers little shows little, and nothing is drawn as "No" or "Off": the
 * absence says it. Every badge carries words (colour and glyph are never the only signal), the
 * open dot included. Two of them go somewhere (the shop and the gifting page) and look it: a
 * pressed state and a focus ring, with a hit area grown to 44px around a 32px capsule.
 *
 * Open or closed comes from the portal (`fetchStallStatus`), which verifies the stall's signed
 * record; an answer it could not give (`unknown`) draws no dot rather than a guess.
 */
export function StallBadges({
  pubkey,
  record,
  nip05,
  align = 'center',
}: {
  pubkey: string
  /** The stall's published record, or null when it could not be read (then only the status shows). */
  record: MerchantProfile | null | undefined
  /** The stall's handle, for the gifting page link. */
  nip05?: string
  /** Centred under a centred header, or flush with a left-aligned card. */
  align?: 'center' | 'start'
}) {
  const [status, setStatus] = useState<OpenStatus | undefined>(undefined)
  useEffect(() => {
    let live = true
    void fetchStallStatus(pubkey).then((s) => {
      if (live) setStatus(s.status)
    })
    return () => {
      live = false
    }
  }, [pubkey])

  const selling = record?.acceptsCards === true && record.salesClosed !== true
  const processor = record?.cardProcessor === 'paypal' ? 'paypal' : 'stripe'
  const shopUrl = record?.onlineShop?.url
  // The gifting page sells by card, so it is only worth a link while the stall takes cards.
  const giftingUrl = selling ? giftingPageUrl(nip05) : null
  const currency = record?.issuanceCurrency?.trim().toUpperCase()
  const known = status === 'open' || status === 'closed'

  if (!known && !selling && !shopUrl && !giftingUrl && !currency) return null

  return (
    <ul
      className={`flex flex-wrap items-center gap-1 ${align === 'center' ? 'justify-center' : 'justify-start'}`}
      aria-label="About this stall" data-testid="stall-badges">
      {known && (
        <li className={CAPSULE} data-testid="badge-status">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${status === 'open' ? 'bg-green-500' : 'bg-red-500'}`}
            aria-hidden
          />
          {status === 'open' ? 'Open' : 'Closed'}
          <span className="sr-only"> for business</span>
        </li>
      )}
      {selling && (
        <li className={CAPSULE} data-testid="badge-payments">
          <span className="sr-only">Takes online payments through </span>
          <ProcessorLogo processor={processor} className="h-3 w-3 shrink-0" />
          {processorName(processor)}
        </li>
      )}
      {shopUrl && (
        <li data-testid="badge-shop">
          <a href={shopUrl} target="_blank" rel="noopener noreferrer" className={`${CAPSULE} ${LINK}`}>
            <ShoppingBag className="h-3.5 w-3.5 shrink-0" aria-hidden />
            Online shop
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </li>
      )}
      {giftingUrl && (
        <li data-testid="badge-gifting">
          <a href={giftingUrl} target="_blank" rel="noopener noreferrer" className={`${CAPSULE} ${LINK}`}>
            <Gift className="h-3.5 w-3.5 shrink-0" aria-hidden />
            Gifting
            <span className="sr-only"> page (opens in a new tab)</span>
          </a>
        </li>
      )}
      {currency && (
        <li className={CAPSULE} data-testid="badge-currency">
          {/* No glyph: a currency code says what it is, and the row stays on one line. */}
          <span className="sr-only">Vouchers in </span>
          {currency}
        </li>
      )}
    </ul>
  )
}

/**
 * A hairline capsule: 32px tall, 13px medium text with tabular figures, the glyph one step
 * quieter than the words. The same in every badge, so the row reads as one object. Padding is
 * tight enough that the usual four (open, payments, gifting, currency) sit on one line of a
 * phone-width card. A brand mark is solid where the line icons are stroked, so it is drawn a
 * size smaller to carry the same visual weight.
 */
const CAPSULE =
  'inline-flex h-8 items-center gap-1 rounded-full border border-mono-200 px-2.5 text-[13px] font-medium tabular-nums text-mono-700 dark:border-mono-800 dark:text-mono-300 [&>svg]:text-mono-500'

/** The two badges that go somewhere: pressed and focus states, and a 44px hit area. */
const LINK =
  'pressable relative outline-none ring-mono-400 after:absolute after:-inset-1.5 after:content-[""] hover:border-mono-300 hover:text-mono-900 focus-visible:ring-2 dark:hover:border-mono-700 dark:hover:text-mono-50'
