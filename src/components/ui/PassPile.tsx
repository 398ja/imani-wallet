import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Clock, Search, X } from 'lucide-react'

import { useBranding } from '../../hooks/useBranding'
import type { ExpiryState } from '../../lib/couponExpiry'
import { formatFace, handleLabel, UNKNOWN_STALL } from '../../lib/format'
import { DEFAULT_BACKGROUND_COLOR, DEFAULT_FOREGROUND_COLOR } from '../../lib/pass'
import { printShadow } from '../../lib/printShadow'
import { Avatar } from './Avatar'
import { ExpiryBadge } from './ExpiryBadge'
import { ImaniMark } from './ImaniMark'
import { RemoteImage } from './RemoteImage'

/*
 * The customer's stalls as one pile of passes, the way a phone wallet keeps cards.
 *
 * Shared by Home and by Send's "which voucher" step, so the card you see on Home is the
 * card you pick when paying. Each card shows only its top band (logo, name, handle,
 * balance) and the last one shows whole. Tapping a card lifts it to the top at full
 * size and the rest fall away; the caller decides what goes under it.
 *
 * Past four stalls the pile scrolls in its own window like a vertical carousel, snapping
 * card by card; cards that pass the top tuck under the edge, smaller each step, so there
 * is always a sign of more above. Past six, a find field narrows it by word start.
 * Stalls with vouchers about to expire come first, with a clock beside the balance,
 * because those are the ones worth spending first.
 */

export interface PileItem {
  /** Unique per card: a stall, or a stall and unit on Send. */
  key: string
  pubkey: string
  /** The stored name, used until the stall's profile is known. */
  fallbackName?: string
  /** Minor units. */
  total: number
  unit: string
  decimals: number
  count: number
  /** The stall's soonest coupon inside the week, when there is one. */
  expiring?: ExpiryState
}

export const OPEN_H = 196
const CARD_H = 150
const SCROLL_AFTER = 4

/*
 * The card's lift, three layers. The drop below is what floats the front card off the page.
 * In a pile, though, every card but the last has its lower edge buried under the next, so
 * that drop never shows where cards meet. The second layer casts UP onto the card beneath,
 * a short tight shade along the seam, the way one plastic card shades the next in a real
 * wallet. The inset hairline catches light on the top edge, so two dark cards (the default
 * brand colour is near black, and dark mode puts the pile on black) still part visibly. It
 * rides an overlay of its own because an inset shadow on the card would sit under the banner.
 * All on the card itself, so it moves, scales and fades with it.
 */
const CARD_SHADOW = 'shadow-[0_10px_30px_-12px_rgba(0,0,0,0.45),0_-8px_20px_-6px_rgba(0,0,0,0.45)]'
const CARD_EDGE = 'shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]'

function bandFor(n: number): number {
  return n <= 4 ? 74 : n <= 7 ? 64 : 56
}

export function FindField({ query, onQuery, count }: { query: string; onQuery: (q: string) => void; count: number }) {
  return (
    <label className="mb-3 flex items-center gap-2 rounded-xl bg-mono-100 px-3 py-2.5 dark:bg-mono-900">
      <Search className="h-4 w-4 shrink-0 text-mono-400" aria-hidden />
      <span className="sr-only">Find a stall</span>
      <input
        type="search"
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder={`Find among ${count} stalls`}
        autoComplete="off"
        className="min-w-0 flex-1 bg-transparent text-[15px] text-mono-900 outline-none placeholder:text-mono-400 dark:text-mono-50"
      />
      {query && (
        <button type="button" onClick={() => onQuery('')} aria-label="Clear" className="pressable text-mono-400">
          <X className="h-4 w-4" aria-hidden />
        </button>
      )}
    </label>
  )
}

/** One card of the pile, branded from the stall's own profile. The stall page shows the same card. */
export function PileCard({ item, height }: { item: PileItem; height: number }) {
  const { branding, loading } = useBranding(item.pubkey)
  const name = branding?.organizationName || item.fallbackName || UNKNOWN_STALL
  const fg = branding?.foregroundColor || DEFAULT_FOREGROUND_COLOR
  const bg = branding?.backgroundColor || DEFAULT_BACKGROUND_COLOR
  const soon = item.expiring?.kind === 'live' && item.expiring.tone !== 'calm'
  return (
    <div
      className={`relative isolate overflow-hidden rounded-3xl ${CARD_SHADOW}`}
      style={{ height, backgroundColor: bg, color: fg, textShadow: printShadow(fg) }}
    >
      {branding?.bannerUrl && (
        <div className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
          <RemoteImage src={branding.bannerUrl} className="h-full w-full" />
        </div>
      )}
      <div className="pointer-events-none absolute inset-0 -z-10 bg-gradient-to-b from-black/10 via-transparent to-black/40" aria-hidden />
      <div className="flex h-full flex-col justify-between p-4">
        <div className="flex items-center gap-3">
          <Avatar src={branding?.logoUrl} name={name} pubkey={item.pubkey} loading={loading} framed size="md" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold leading-tight">{name}</p>
            {branding?.nip05 && <p className="truncate text-xs opacity-85">{handleLabel(branding.nip05)}</p>}
          </div>
          <p className="tabular-nums flex shrink-0 items-center gap-1.5 text-lg font-semibold tracking-tight">
            {/* The expiry tag sits at the card's foot, hidden in a pile; this keeps the cue on the band. */}
            {soon && <Clock className="h-4 w-4 text-amber-300" aria-hidden />}
            {formatFace(item.total, item)}
          </p>
        </div>
        <div className="flex items-end justify-between gap-2">
          <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-medium">
            <span className="opacity-90">{item.count === 1 ? '1 voucher' : `${item.count} vouchers`}</span>
            {item.expiring && <ExpiryBadge state={item.expiring} className="[text-shadow:none]" />}
          </span>
          {/* Whose wallet this lives in, bottom right, the same mark as every pass. */}
          <span role="img" aria-label="imani" className="shrink-0 text-white">
            <ImaniMark outlined className="h-[18px] w-[18px]" style={{ filter: 'drop-shadow(0 2px 3px rgba(0,0,0,0.45))' }} />
          </span>
        </div>
      </div>
      <div className={`pointer-events-none absolute inset-0 rounded-3xl ${CARD_EDGE}`} aria-hidden />
    </div>
  )
}

export function PassPile({
  items,
  open,
  onOpen,
  query = '',
}: {
  items: PileItem[]
  open: string | null
  onOpen: (key: string) => void
  query?: string
}) {
  const BAND = bandFor(items.length)
  const scroller = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(0)
  const openIndex = open ? items.findIndex((s) => s.key === open) : -1
  const fullHeight = BAND * (items.length - 1) + CARD_H
  const scrolls = !open && items.length > SCROLL_AFTER
  // Room above the front card for the tucked ones to peek out.
  const PAD = scrolls ? 20 : 0

  useEffect(() => {
    if (!open) return
    // Setting it fires a scroll event, which resets `top` too.
    if (scroller.current) scroller.current.scrollTop = 0
  }, [open])

  if (items.length === 0) {
    return <p className="py-10 text-center text-sm text-mono-500">No stall matches “{query}”.</p>
  }

  return (
    <div
      ref={scroller}
      onScroll={(e) => setTop(e.currentTarget.scrollTop)}
      className={`spring relative -mx-2 px-2 transition-[height] ${
        scrolls ? 'no-scrollbar snap-y snap-mandatory overflow-y-auto overscroll-contain' : ''
      }`}
      style={{
        height: open
          ? OPEN_H + 24
          : scrolls
            ? `min(${fullHeight + PAD}px, max(330px, calc(100dvh - 330px)))`
            : fullHeight,
      }}
    >
      <div className="relative" style={{ height: scrolls ? fullHeight + PAD + 16 : '100%' }}>
        {scrolls &&
          items.map((s, i) => (
            <div key={`snap-${s.key}`} aria-hidden className="absolute inset-x-0 snap-start" style={{ top: i * BAND, height: 1 }} />
          ))}
        {items.map((item, i) => {
          const isOpen = item.key === open
          // How far this card has slid past the top of the window, in bands.
          const past = scrolls ? Math.max(0, (top - i * BAND) / BAND) : 0
          const tucked = Math.min(past, 4)
          const y = open
            ? isOpen
              ? 0
              : OPEN_H + 40 + (i - (i > openIndex ? 1 : 0)) * 10
            : past > 0
              ? top + PAD - tucked * 6
              : i * BAND + PAD
          const scale = open && !isOpen ? 0.94 : 1 - tucked * 0.03
          const hidden = (open && !isOpen) || past > 0.5
          const style: CSSProperties = {
            transform: `translateY(${y}px) scale(${scale})`,
            transformOrigin: 'top center',
            opacity: open && !isOpen ? 0 : past > 3 ? Math.max(0, 4 - past) : 1,
            zIndex: isOpen ? 50 : i,
            pointerEvents: hidden ? 'none' : 'auto',
            // Scrolling drives the cards frame by frame; a transition would make them lag the finger.
            transition: scrolls ? 'opacity 100ms' : undefined,
          }
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onOpen(item.key)}
              aria-expanded={isOpen}
              aria-hidden={hidden || undefined}
              tabIndex={hidden ? -1 : undefined}
              className="pressable spring absolute inset-x-0 top-0 block text-left transition-[transform,opacity]"
              style={style}
            >
              <PileCard item={item} height={isOpen ? OPEN_H : CARD_H} />
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** The heading row over a lifted card: its name, and the way back to the pile. */
export function PileHeading({ children, onClose, closeLabel = 'Close' }: { children: ReactNode; onClose?: () => void; closeLabel?: string }) {
  return (
    <div className="mb-3 flex items-baseline justify-between gap-3">
      <h2 className="min-w-0 truncate text-[22px] font-semibold tracking-tight text-mono-900 dark:text-mono-50">{children}</h2>
      {onClose && (
        <button type="button" onClick={onClose} className="pressable inline-flex shrink-0 items-center gap-1 text-sm font-medium text-mono-500">
          <X className="h-4 w-4" aria-hidden /> {closeLabel}
        </button>
      )}
    </div>
  )
}
