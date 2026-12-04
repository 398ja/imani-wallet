import { useState } from 'react'

import { Skeleton } from './ui/Skeleton'
import { formatFace } from '../lib/format'
import { homeTotalKey } from '../lib/homeTotal'
import type { UnitTotal } from '../lib/merchants'
import { cn } from '../lib/utils'


function reducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

function remembered(pubkey: string): string | null {
  try {
    return pubkey ? localStorage.getItem(homeTotalKey(pubkey)) : null
  } catch {
    return null
  }
}

/**
 * Home's total balance (design "Option B"): sits under the header's avatar, one currency at a time.
 *
 * `totals` is `walletTotals` (lib/merchants), the same figure Home always showed: coupons summed
 * per currency, rounded once per voucher. Its order is the ordering rule: largest balance first.
 * Currencies are never added together, so 2+ currencies cycle on tap and wrap round; the chip
 * after the caption names the current one, with a switch glyph only when there is somewhere to go.
 *
 * `null` totals means still loading: a skeleton the size of the figure. Hidden on a terminal,
 * the same as the header hides the key-backup indicator and bell there: a till is someone
 * else's device and the stall's balance is not its business.
 */
export function HomeTotal({
  pubkey,
  totals,
  terminal = false,
}: {
  pubkey: string
  totals: UnitTotal[] | null
  terminal?: boolean
}) {
  const [unit, setUnit] = useState<string | null>(() => remembered(pubkey))
  // Animate only a change the user asked for, never the first paint.
  const [changed, setChanged] = useState(false)

  if (terminal) return null

  if (totals === null) {
    return (
      <div aria-busy="true" className="mb-5">
        <p className="text-[11px] uppercase tracking-[0.04em] text-mono-500">Total</p>
        <Skeleton className="mt-0.5 h-[31px] w-36" />
      </div>
    )
  }

  const found = totals.findIndex((t) => t.unit === unit)
  const index = found >= 0 ? found : 0
  const current = totals[index]
  const many = totals.length > 1
  const next = many ? totals[(index + 1) % totals.length] : undefined
  const figure = current ? formatFace(current.minor, current) : formatFace(0, undefined)

  const advance = () => {
    if (!next) return
    setUnit(next.unit)
    setChanged(!reducedMotion())
    try {
      if (pubkey) localStorage.setItem(homeTotalKey(pubkey), next.unit)
    } catch {
      // Private mode: the choice just does not survive a reload.
    }
  }

  return (
    <button
      type="button"
      onClick={advance}
      onKeyDown={(e) => {
        // A native button already clicks on Enter/Space; handled here so keyboards do not double up.
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          advance()
        }
      }}
      aria-label={next ? `Total ${figure}, tap for ${next.unit}` : `Total ${figure}`}
      aria-live="polite"
      className={cn(
        'mb-5 block select-none rounded-md text-left outline-none ring-mono-400 focus-visible:ring-2',
        'transition-transform duration-100 ease-out motion-reduce:transition-none',
        many ? 'cursor-pointer active:scale-[0.97]' : 'cursor-default',
      )}
      style={{ WebkitTapHighlightColor: 'transparent', touchAction: 'manipulation' }}
    >
      <span className="flex items-center text-[11px] uppercase tracking-[0.04em] text-mono-500">
        Total
        {current && (
          <span
            data-testid="home-total-chip"
            className="ml-1.5 inline-flex items-center gap-1 rounded-full border border-mono-200 bg-white px-[7px] py-px text-[11px] font-semibold normal-case tracking-normal text-mono-500 dark:border-mono-700 dark:bg-mono-900"
          >
            {current.unit}
            {many && <span aria-hidden="true">⇅</span>}
          </span>
        )}
      </span>
      <span
        data-testid="home-total-figure"
        className="block h-[31px] text-[28px] font-bold leading-[1.1] tracking-[-0.02em] tabular-nums text-mono-900 dark:text-mono-50"
      >
        <span key={current?.unit ?? ''} className={cn('block', changed && 'total-fade')}>
          {figure}
        </span>
      </span>
    </button>
  )
}
