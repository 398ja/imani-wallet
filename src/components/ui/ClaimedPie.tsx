/**
 * How much of a voucher has come back, as a tiny pie.
 *
 * Sits where the vouchers list used to show a clock. The ring and the empty
 * part are neutral mono (the ring goes red when urgent, see below); the claimed wedge takes a colour, and that
 * colour is the voucher's expiry tone (`pieExpiry`): green while fine, amber
 * inside the week, red on the last day or once expired. The same palette as
 * `ExpiryBadge`, with lighter shades in dark mode so the wedge keeps its
 * contrast on a dark row.
 *
 * Geometry is a 16 unit grid drawn at 16px (`h-4 w-4`, the clock's size), so
 * one unit is one CSS pixel: whole-pixel centre and radii, a 1.5px ring like
 * the lucide icons beside it, and a 1.25px gap between ring and wedge so the
 * two never blur together at 1x. At 2x every edge lands on a device pixel.
 */
import { R_RING, wedgePath, type PieTone } from '../../lib/claimedPie'

const FILL: Record<PieTone, string> = {
  fine: 'text-green-600 dark:text-green-400',
  // 600, not 500: a graphic needs 3:1 against the row (WCAG 1.4.11), and amber-500 on white is ~2.1:1.
  soon: 'text-amber-600 dark:text-amber-400',
  urgent: 'text-red-600 dark:text-red-400',
}

export function ClaimedPie({
  percent,
  tone = 'fine',
  className = 'h-4 w-4',
  label,
}: {
  /** 0..100; out of range and non-numbers are clamped. */
  percent: number
  tone?: PieTone
  className?: string
  /** Replaces the default "N% claimed" accessible name. */
  label?: string
}) {
  const p = Number.isFinite(percent) ? Math.min(100, Math.max(0, Math.round(percent))) : 0
  const d = wedgePath(p)
  const name = label ?? `${p}% claimed`
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      role="img"
      aria-label={name}
      data-percent={p}
      data-tone={tone}
      className={`shrink-0 text-mono-400 dark:text-mono-500 ${className}`}
    >
      {/* The ring turns red too on the last day or once expired, so a voucher with nothing
          claimed (no wedge to colour) still carries the red the clock used to show. */}
      {/* The same words as a tooltip for a pointer, so the glyph explains itself on hover
          without a caption taking width from the row's own lines. */}
      <title>{name}</title>
      <circle cx={8} cy={8} r={R_RING} stroke="currentColor" strokeWidth={1.5} className={tone === 'urgent' ? FILL.urgent : undefined} />
      {d ? <path d={d} fill="currentColor" className={FILL[tone]} /> : null}
    </svg>
  )
}
