import { useId, type ReactNode } from 'react'
import { cn } from '../../lib/utils'

/*
 * The one way the app asks "how much?".
 *
 * The figure is the point of the screen, so it is printed big and centred in the
 * display size (`text-amount`) with the currency symbol beside it in a quieter
 * grey, the way a till or a banking app shows it. There is no box: the field grows
 * with what is typed, so the number never sits lost in a wide empty border.
 *
 * When there is a ceiling (what you hold at a stall), ¼, ½ and All sit under the
 * figure so the common amounts are one tap. Without a ceiling (selling, buying,
 * a monthly plan) the row is simply absent.
 *
 * The label stays a real `<label>` for screen readers and tests; sighted users
 * read the screen's own heading ("How much?").
 */

interface AmountEntryProps {
  /** Accessible name, e.g. "Amount (EUR)". Visually hidden unless `showLabel`. */
  label: string
  showLabel?: boolean
  /** ISO 4217 code or a merchant's own unit. */
  currency: string
  decimals: number
  value: string
  onChange: (value: string) => void
  /** Ceiling in minor units. Enables the ¼ · ½ · All row. */
  max?: number
  /** A quiet line under the figure (available balance, a hint, a warning). */
  caption?: ReactNode
  placeholder?: string
  autoFocus?: boolean
  disabled?: boolean
  id?: string
  className?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
}

/** "€", "₦", "£", or the unit itself when it is not a currency (SAT, a stall's points). */
function currencySymbol(currency: string): string {
  try {
    const part = new Intl.NumberFormat(undefined, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
      .formatToParts(0)
      .find((p) => p.type === 'currency')
    return part?.value ?? currency
  } catch {
    return currency
  }
}

function toText(minor: number, decimals: number): string {
  return (minor / 10 ** decimals).toFixed(decimals)
}

export function AmountEntry({
  label,
  showLabel,
  currency,
  decimals,
  value,
  onChange,
  max,
  caption,
  placeholder,
  autoFocus,
  disabled,
  id,
  className,
  ...aria
}: AmountEntryProps) {
  const generated = useId()
  const inputId = id ?? generated
  const symbol = currencySymbol(currency)
  const shown = value || placeholder || '0'
  // Long figures step down a size so ₦1,250,000 still fits a phone without scrolling.
  const size = shown.length > 9 ? 'text-[2.25rem]' : 'text-amount'
  const picks: [string, number][] | null =
    max && max > 0
      ? [
          ['¼', Math.floor(max / 4)],
          ['½', Math.floor(max / 2)],
          ['All', max],
        ]
      : null

  return (
    <div className={cn('space-y-4', className)}>
      <div>
        <label
          htmlFor={inputId}
          className={showLabel ? 'mb-1 block text-center text-sm font-medium text-mono-500' : 'sr-only'}
        >
          {label}
        </label>
        <div className="flex items-baseline justify-center py-2">
          <span
            aria-hidden
            className={cn('font-semibold text-mono-400', symbol.length > 1 ? 'mr-2 text-xl' : 'text-3xl')}
          >
            {symbol}
          </span>
          <input
            id={inputId}
            inputMode={decimals > 0 ? 'decimal' : 'numeric'}
            autoComplete="off"
            placeholder={placeholder ?? (decimals > 0 ? '0.00' : '0')}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            autoFocus={autoFocus}
            disabled={disabled}
            aria-describedby={aria['aria-describedby']}
            aria-invalid={aria['aria-invalid'] || undefined}
            style={{ width: `${Math.max(1, shown.length) + 0.5}ch` }}
            className={cn(
              'tabular min-w-0 max-w-full bg-transparent text-left font-semibold tracking-tight text-mono-900 outline-none',
              'placeholder:text-mono-300 disabled:opacity-50 dark:text-mono-50 dark:placeholder:text-mono-600',
              size,
            )}
          />
        </div>
        {caption && <div className="mt-1 text-center text-sm text-mono-500">{caption}</div>}
      </div>
      {picks && (
        <div className="flex gap-2">
          {picks.map(([pick, minor]) => (
            <button
              key={pick}
              type="button"
              disabled={disabled || minor <= 0}
              onClick={() => onChange(toText(minor, decimals))}
              aria-label={pick === 'All' ? 'Use all' : `Use ${pick === '¼' ? 'a quarter' : 'half'}`}
              className="pressable flex-1 rounded-full bg-mono-100 py-2 text-sm font-medium text-mono-700 disabled:opacity-40 dark:bg-mono-800 dark:text-mono-200"
            >
              {pick}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
