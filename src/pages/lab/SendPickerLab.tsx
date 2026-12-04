/**
 * DESIGN LAB, dev only: three directions for the send flow's "Which voucher?" step.
 *
 * Open /lab/send-picker?v=wallet|handoff|carousel in `npm run dev`. Nothing here
 * ships: main.tsx mounts it only when import.meta.env.DEV. The data is canned so
 * the concepts can be judged on design alone. The chosen direction gets rebuilt
 * inside SendPage on the real hooks (useBranding, useIdentity) afterwards.
 *
 * Shared rules, from the apple-design skill:
 *  - the person you are paying is on screen the whole time (wayfinding: who, how much, from what)
 *  - every stall shows its face: avatar always, banner where there is room
 *  - feedback on press, motion that starts from where things are, no overshoot on a tap
 *  - amounts in tabular figures, so the right edge of a column lines up
 *  - prefers-reduced-motion swaps every slide for a cross-fade
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowRight, BadgeCheck, ChevronRight, Clock, QrCode, ScanLine, Search, Send, Store, X } from 'lucide-react'

import { AmountEntry } from '../../components/ui/AmountEntry'
import { Avatar } from '../../components/ui/Avatar'
import { ImaniMark } from '../../components/ui/ImaniMark'
import { printShadow } from '../../lib/printShadow'

// ── Canned data ────────────────────────────────────────────────────────────

function art(a: string, b: string, c: string, shape: 'hills' | 'waves' | 'sun' | 'grid'): string {
  const shapes = {
    hills: `<path d="M0 150 Q90 90 180 140 T360 120 V240 H0Z" fill="${c}" opacity=".55"/><path d="M0 190 Q120 140 240 180 T360 170 V240 H0Z" fill="${c}"/>`,
    waves: `<path d="M0 140 C60 110 120 170 180 140 S300 110 360 140 V240 H0Z" fill="${c}" opacity=".6"/><path d="M0 180 C60 150 120 210 180 180 S300 150 360 180 V240 H0Z" fill="${c}"/>`,
    sun: `<circle cx="270" cy="70" r="46" fill="${c}" opacity=".85"/><rect y="170" width="360" height="70" fill="${c}" opacity=".5"/>`,
    grid: `<g stroke="${c}" stroke-width="10" opacity=".5">${Array.from({ length: 9 }, (_, i) => `<line x1="${i * 45}" y1="0" x2="${i * 45 - 120}" y2="240"/>`).join('')}</g>`,
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 240"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="360" height="240" fill="url(#g)"/>${shapes[shape]}</svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

function face(bg: string, fg: string, glyph: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="${bg}"/><text x="40" y="53" font-family="Georgia,serif" font-size="38" font-weight="700" text-anchor="middle" fill="${fg}">${glyph}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

interface Stall {
  key: string
  name: string
  handle: string
  logo: string
  banner: string
  fg: string
  amount: string
  figure: number
  currency: string
  count: number
  /** A coupon in this holding runs out soon: worth spending first. */
  expiring?: string
}

const STALLS: Stall[] = [
  {
    key: 'rosa',
    name: 'Rosa Green Farm',
    handle: '@rosagreen',
    logo: face('#2f6b3a', '#f4efe2', 'R'),
    banner: art('#9cc67a', '#3e7d4a', '#2c5a33', 'hills'),
    fg: 'rgb(255,255,255)',
    amount: '€24.50',
    figure: 24.5,
    currency: '€',
    count: 3,
    expiring: 'Expires in 4 days',
  },
  {
    key: 'bridge',
    name: 'Bridge Street Coffee',
    handle: '@bridgecoffee',
    logo: face('#3b2618', '#f3d9b1', 'B'),
    banner: art('#e8c39e', '#7a4a2b', '#4a2c19', 'sun'),
    fg: 'rgb(255,255,255)',
    amount: '€12.00',
    figure: 12,
    currency: '€',
    count: 2,
  },
  {
    key: 'kofi',
    name: "Kofi's Bakery",
    handle: '@kofibakes',
    logo: face('#f1c453', '#5a3a07', 'K'),
    banner: art('#ffe7a8', '#f0a63a', '#c97a16', 'waves'),
    fg: 'rgb(255,255,255)',
    amount: '€5.00',
    figure: 5,
    currency: '€',
    count: 1,
  },
  {
    key: 'lagos',
    name: 'Lagos Fabrics',
    handle: '@lagosfabrics',
    logo: face('#1d3f8f', '#ffd65a', 'L'),
    banner: art('#4c7bd9', '#1a2f6e', '#ffd65a', 'grid'),
    fg: 'rgb(255,255,255)',
    amount: '₦18,000',
    figure: 18000,
    currency: '₦',
    count: 4,
  },
]

/** Six more, for the "ten stalls" question: ?n=10. */
const MORE: Stall[] = (
  [
    ['tidewater', 'Tidewater Fish Co.', '@tidewater', '#0f4c5c', '#e0f4f7', 'T', ['#7cc6d6', '#0f4c5c', '#e0f4f7', 'waves'], '€31.20', 31.2, 2],
    ['mama', "Mama Ngozi's Kitchen", '@mamangozi', '#8c2f1b', '#ffe3c2', 'M', ['#ffb37a', '#b3412a', '#7a1f10', 'sun'], '€8.75', 8.75, 1],
    ['olive', 'Olive & Thyme Deli', '@olivethyme', '#55602a', '#eef0d8', 'O', ['#c9d29b', '#6b7a35', '#3f4a1c', 'hills'], '€15.00', 15, 3],
    ['volt', 'Volt Bike Repair', '@voltbikes', '#111111', '#f5e600', 'V', ['#3a3a3a', '#0d0d0d', '#f5e600', 'grid'], '€40.00', 40, 1],
    ['bloom', 'Bloom Flower Stand', '@bloomflowers', '#c2417a', '#fff0f6', 'B', ['#ffc2dc', '#d9568f', '#9e2a5e', 'waves'], '€6.50', 6.5, 2],
    ['accra', 'Accra Beads', '@accrabeads', '#6a3fa0', '#ffd86b', 'A', ['#b79be0', '#4b2a7a', '#ffd86b', 'grid'], '₦7,500', 7500, 1],
  ] as const
).map(([key, name, handle, lbg, lfg, g, [a, b, c, shape], amount, figure, count]) => ({
  key,
  name,
  handle,
  logo: face(lbg, lfg, g),
  banner: art(a, b, c, shape),
  fg: 'rgb(255,255,255)',
  amount,
  figure,
  currency: amount[0],
  count,
}))

const LAB_N = Number(new URLSearchParams(window.location.search).get('n') ?? 4)
/** ?n picks how many stalls the wallet holds (1 to 10). */
const HELD: Stall[] = [...STALLS, ...MORE].slice(0, Math.max(1, Math.min(10, LAB_N)))

const RECIPIENT = {
  name: 'Amara Okafor',
  handle: '@amara',
  avatar: face('#d9c4f2', '#4b2a7a', 'A'),
}

// ── Motion ─────────────────────────────────────────────────────────────────

/*
  A critically damped spring (damping 1.0, response ~0.4s) as a CSS `linear()` curve: the
  skill's default for anything a tap moves. No bounce, because a tap carries no momentum.
  The carousel's snap is the one place a gesture did carry momentum, and the browser's own
  scroll-snap physics handles that.
*/
const LAB_CSS = `
.lab { --spring: linear(0, 0.06 2%, 0.22 6%, 0.45 12%, 0.68 20%, 0.84 29%, 0.93 38%, 0.975 48%, 0.992 60%, 1); }
.lab .spring { transition-timing-function: var(--spring); transition-duration: 420ms; }
.lab .tabular { font-variant-numeric: tabular-nums; }
.lab .snap-x { scroll-snap-type: x mandatory; scrollbar-width: none; }
.lab .snap-x::-webkit-scrollbar { display: none; }
.lab .snap-center { scroll-snap-align: center; scroll-snap-stop: always; }
@keyframes lab-flow { to { stroke-dashoffset: -16; } }
.lab .flow { stroke-dasharray: 4 4; animation: lab-flow 1.2s linear infinite; }
@media (prefers-reduced-motion: reduce) {
  .lab .spring { transition-property: opacity !important; transition-duration: 200ms; }
  .lab .flow { animation: none; }
}
`

// ── Shared pieces ──────────────────────────────────────────────────────────

/** Who the money goes to. On every concept, at the top, the whole time. */
function RecipientChip({ compact }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar src={RECIPIENT.avatar} name={RECIPIENT.name} size={compact ? 'md' : 'lg'} />
      <div className="min-w-0">
        <p className="text-xs font-medium uppercase tracking-wide text-mono-500">Sending to</p>
        <p className="flex items-center gap-1 truncate text-base font-semibold text-mono-900 dark:text-mono-50">
          {RECIPIENT.name}
          <BadgeCheck className="h-4 w-4 shrink-0 text-sky-500" aria-label="Verified" />
        </p>
        <p className="truncate text-xs text-mono-500">{RECIPIENT.handle}</p>
      </div>
    </div>
  )
}

function ExpiryTag({ text, onBanner }: { text: string; onBanner?: boolean }) {
  return (
    <span
      className={
        onBanner
          ? 'inline-flex items-center gap-1 rounded-full bg-black/35 px-2 py-0.5 text-[11px] font-medium text-white backdrop-blur-md'
          : 'inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
      }
    >
      <Clock className="h-3 w-3" aria-hidden />
      {text}
    </span>
  )
}

function PrimaryButton({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      className="pressable flex w-full items-center justify-center gap-2 rounded-2xl bg-mono-900 py-4 text-base font-semibold text-white disabled:opacity-40 dark:bg-mono-50 dark:text-mono-900"
    >
      {children}
    </button>
  )
}

/** The pass's imani mark, now in the bottom-right corner (same mark and shadow as Pass.tsx). */
function ImaniBadge() {
  return (
    <span role="img" aria-label="imani" className="text-white">
      <ImaniMark outlined className="h-[18px] w-[18px]" style={{ filter: 'drop-shadow(0 2px 3px rgba(0,0,0,0.45))' }} />
    </span>
  )
}

/** The stall's banner with its name and balance printed over it, like the home deck's pass. */
function MiniPass({ stall, height, children, hideAmount }: { stall: Stall; height: number; children?: ReactNode; hideAmount?: boolean }) {
  const shadow = printShadow(stall.fg)
  return (
    <div className="relative overflow-hidden rounded-3xl shadow-[0_10px_30px_-12px_rgba(0,0,0,0.45)]" style={{ height }}>
      <img src={stall.banner} alt="" className="absolute inset-0 h-full w-full object-cover" />
      <div className="absolute inset-0 bg-gradient-to-b from-black/10 via-transparent to-black/45" />
      <div className="relative flex h-full flex-col justify-between p-4" style={{ color: stall.fg, textShadow: shadow }}>
        <div className="flex items-center gap-3">
          <Avatar src={stall.logo} name={stall.name} size="md" framed />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold leading-tight">{stall.name}</p>
            <p className="truncate text-xs opacity-85">{stall.handle}</p>
          </div>
          {!hideAmount && (
            <p className="tabular flex items-center gap-1.5 text-lg font-semibold tracking-tight">
              {/* The expiry tag sits at the card's foot, hidden in a pile; this keeps the cue on the band. */}
              {stall.expiring && <Clock className="h-4 w-4 text-amber-300" aria-label={stall.expiring} />}
              {stall.amount}
            </p>
          )}
        </div>
        {children}
      </div>
    </div>
  )
}

// ── Concept A: Wallet ──────────────────────────────────────────────────────

/*
  The home deck, folded. Every holding is its own pass, stacked so only the top band shows,
  which is where a pass keeps the stall's face, name and balance. Tap one: it lifts to the
  top, the rest sink out of the way, and the amount is asked for right on the card. Picking
  and amount become one step, and the voucher you are spending never leaves the screen.
*/
/** Filter and order the held stalls: expiring first, then by word-start match on the query. */
function useStallFilter(initialQuery?: string) {
  const [query, setQuery] = useState(initialQuery ?? '')
  const q = query.trim().toLowerCase()
  const stalls = [...HELD]
    .sort((a, b) => Number(!!b.expiring) - Number(!!a.expiring))
    // Word starts, not substrings: "b" finds Bridge and Bloom, not every name with a b in it.
    .filter((s) => !q || `${s.name} ${s.handle.slice(1)}`.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.startsWith(q)))
  return { query, setQuery, stalls }
}

/** Shown once a wallet holds more than six stalls: below that, the pile is already scannable. */
function FindField({ query, onQuery }: { query: string; onQuery: (v: string) => void }) {
  if (HELD.length <= 6) return null
  return (
    <label className="mb-4 flex items-center gap-2 rounded-xl bg-mono-200/60 px-3 py-2 dark:bg-mono-800">
      <Search className="h-4 w-4 text-mono-500" aria-hidden />
      <input
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder={`Find among ${HELD.length} stalls`}
        className="w-full bg-transparent text-[15px] text-mono-900 outline-none placeholder:text-mono-500 dark:text-mono-50"
      />
      {query && (
        <button type="button" onClick={() => onQuery('')} className="pressable text-mono-500" aria-label="Clear">
          <X className="h-4 w-4" />
        </button>
      )}
    </label>
  )
}

/*
  The pile itself, shared by Home and Send so the two screens are the same object.
  Scaling to many stalls, the way Apple Wallet does: the bands tighten as the stack grows
  (74px for a few, 56px at eight or more, which still fits the avatar, name and balance), so
  ten stalls fit one phone screen. Tap one: it lifts to the top and the rest sink away.
*/
function StallPile({
  stalls,
  open,
  onOpen,
  query,
}: {
  stalls: Stall[]
  open: string | null
  onOpen: (key: string) => void
  query: string
}) {
  const BAND = HELD.length <= 4 ? 74 : HELD.length <= 7 ? 64 : 56
  const OPEN_H = 196
  const openIndex = open ? stalls.findIndex((s) => s.key === open) : -1
  const scroller = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(0)
  /*
    A vertical carousel. The pile lives in its own window that a thumb can flick,
    snapping band by band. A card that scrolls past the top does not vanish: it tucks
    under the edge, a little smaller each step, like passes sliding into a wallet
    sleeve, so you always see where you are and that there is more above.
  */
  const fullHeight = BAND * (stalls.length - 1) + 150
  const scrolls = !open && stalls.length > 4
  // Room above the front card for the tucked ones to peek out.
  const PAD = scrolls ? 20 : 0
  useEffect(() => {
    if (open && scroller.current) scroller.current.scrollTop = 0
    if (open) setTop(0)
  }, [open])
  if (stalls.length === 0) return <p className="py-10 text-center text-sm text-mono-500">No stall matches “{query}”.</p>
  return (
    <div
      ref={scroller}
      onScroll={(e) => setTop(e.currentTarget.scrollTop)}
      className={`spring relative -mx-2 px-2 transition-[height] ${scrolls ? 'snap-y snap-mandatory overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden' : ''}`}
      style={{
        height: open ? OPEN_H + 24 : scrolls ? `min(${fullHeight + PAD}px, max(330px, calc(100dvh - 330px)))` : fullHeight,
      }}
    >
      <div className="relative" style={{ height: scrolls ? fullHeight + PAD + 16 : '100%' }}>
        {scrolls &&
          stalls.map((s, i) => (
            <div key={`snap-${s.key}`} aria-hidden className="absolute inset-x-0 snap-start" style={{ top: i * BAND, height: 1 }} />
          ))}
      {stalls.map((stall, i) => {
        const isOpen = stall.key === open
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
        const style: CSSProperties = {
          transform: `translateY(${y}px) scale(${scale})`,
          transformOrigin: 'top center',
          opacity: open && !isOpen ? 0 : past > 3 ? Math.max(0, 4 - past) : 1,
          zIndex: isOpen ? 50 : i,
          pointerEvents: (open && !isOpen) || past > 0.5 ? 'none' : 'auto',
          transition: scrolls ? 'none' : undefined,
        }
        return (
          <button
            key={stall.key}
            type="button"
            onClick={() => onOpen(stall.key)}
            aria-expanded={isOpen}
            className="spring absolute inset-x-0 top-0 block text-left transition-[transform,opacity] active:brightness-95"
            style={style}
          >
            <MiniPass stall={stall} height={isOpen ? OPEN_H : 150}>
              <div className="flex items-end justify-between">
                <span className="flex items-center gap-2 text-xs font-medium">
                  <span className="opacity-90">{stall.count === 1 ? '1 voucher' : `${stall.count} vouchers`}</span>
                  {stall.expiring && <ExpiryTag text={stall.expiring} onBanner />}
                </span>
                <ImaniBadge />
              </div>
            </MiniPass>
          </button>
        )
      })}
      </div>
    </div>
  )
}

function WalletConcept({ initial, query: initialQuery }: { initial?: string; query?: string }) {
  const [open, setOpen] = useState<string | null>(initial ?? null)
  const [amount, setAmount] = useState('')
  const { query, setQuery, stalls: STALLS } = useStallFilter(initialQuery)
  const openIndex = open ? STALLS.findIndex((s) => s.key === open) : -1

  return (
    <div>
      <div className="mb-6">
        <RecipientChip />
      </div>
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-[22px] font-semibold tracking-tight text-mono-900 dark:text-mono-50">
          {open ? 'How much?' : 'Pay with'}
        </h2>
        {open && (
          <button
            type="button"
            onClick={() => {
              setOpen(null)
              setAmount('')
            }}
            className="pressable inline-flex items-center gap-1 text-sm font-medium text-mono-500"
          >
            <X className="h-4 w-4" aria-hidden /> Change
          </button>
        )}
      </div>

      {!open && <FindField query={query} onQuery={setQuery} />}
      <StallPile stalls={STALLS} open={open} onOpen={setOpen} query={query} />

      {open && openIndex >= 0 && (
        <div className="spring mt-2 space-y-5 transition-opacity">
          {/* The real shared control, so the lab shows exactly what ships. */}
          <AmountEntry
            label="Amount"
            currency={STALLS[openIndex].currency === '₦' ? 'NGN' : 'EUR'}
            decimals={STALLS[openIndex].currency === '₦' ? 0 : 2}
            value={amount}
            onChange={setAmount}
            max={Math.round(STALLS[openIndex].figure * (STALLS[openIndex].currency === '₦' ? 1 : 100))}
          />
          <PrimaryButton disabled={!amount}>
            Review send <ArrowRight className="h-4 w-4" aria-hidden />
          </PrimaryButton>
        </div>
      )}
    </div>
  )
}

// ── Concept B: Handoff ─────────────────────────────────────────────────────

/*
  The calm, fast one. A small bridge says what is happening (your vouchers, a line, their
  face), then an inset grouped list of stalls in the iOS Settings idiom: 44px avatar, name
  and handle, the balance right-aligned in tabular figures. The banner survives as a soft
  wash behind each row's avatar, so every stall still looks like itself without the list
  turning into a gallery. Expiring holdings float to the top with a quiet tag, because those
  are the ones worth spending first.
*/
function HandoffConcept() {
  const ordered = [...HELD].sort((a, b) => Number(!!b.expiring) - Number(!!a.expiring))
  return (
    <div>
      <div className="mb-8 flex items-center justify-center gap-3 pt-2">
        <div className="flex -space-x-3">
          {HELD.slice(0, 3).map((s) => (
            <Avatar key={s.key} src={s.logo} name={s.name} size="md" framed />
          ))}
        </div>
        <svg width="72" height="12" viewBox="0 0 72 12" aria-hidden className="text-mono-300">
          <line x1="2" y1="6" x2="62" y2="6" stroke="currentColor" strokeWidth="2" className="flow" />
          <path d="M62 1 L70 6 L62 11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <Avatar src={RECIPIENT.avatar} name={RECIPIENT.name} size="lg" />
      </div>
      <div className="mb-8 text-center">
        <h1 className="text-[28px] font-semibold leading-tight tracking-tight text-mono-900 dark:text-mono-50">
          Pay {RECIPIENT.name.split(' ')[0]}
        </h1>
        <p className="mt-1 text-sm text-mono-500">
          {RECIPIENT.handle} · choose which vouchers to send from
        </p>
      </div>

      <ul className="overflow-hidden rounded-2xl bg-white shadow-[0_1px_0_rgba(0,0,0,0.04)] dark:bg-mono-900">
        {ordered.map((stall, i) => (
          <li key={stall.key}>
            <button type="button" className="press-row flex w-full items-center gap-3 px-4 py-3 text-left">
              <span className="relative">
                <span
                  className="absolute -inset-1.5 rounded-full opacity-60 blur-md"
                  style={{ backgroundImage: `url("${stall.banner}")`, backgroundSize: 'cover' }}
                  aria-hidden
                />
                <Avatar src={stall.logo} name={stall.name} size="md" className="relative" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-medium text-mono-900 dark:text-mono-50">
                  {stall.name}
                </span>
                <span className="flex items-center gap-2 truncate text-xs text-mono-500">
                  {stall.count === 1 ? '1 voucher' : `${stall.count} vouchers`}
                  {stall.expiring && <ExpiryTag text={stall.expiring.replace('Expires in', 'Ends in')} />}
                </span>
              </span>
              <span className="tabular text-[15px] font-semibold text-mono-900 dark:text-mono-50">{stall.amount}</span>
              <ChevronRight className="h-4 w-4 text-mono-300" aria-hidden />
            </button>
            {i < ordered.length - 1 && <div className="ml-[68px] h-px bg-mono-100 dark:bg-mono-800" />}
          </li>
        ))}
      </ul>
      <p className="mt-3 px-4 text-xs text-mono-400">Only vouchers {RECIPIENT.name.split(' ')[0]} can accept are shown.</p>
    </div>
  )
}

// ── Concept C: Carousel ────────────────────────────────────────────────────

/*
  Flick through your passes like cards in a wallet app. Each is the full home-deck pass, the
  banner big enough to recognise at a glance; the one in the middle is the one you'll pay
  with, and the button below names it ("Pay from Rosa Green Farm") so there is never a
  question what tapping does. Scroll-snap gives the flick its momentum and settle for free,
  and neighbouring cards peek in so it is obvious there is more to the side.
*/
function CarouselConcept() {
  const track = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)

  useEffect(() => {
    const el = track.current
    if (!el) return
    const onScroll = () => {
      const w = el.firstElementChild?.getBoundingClientRect().width ?? 1
      setActive(Math.max(0, Math.min(HELD.length - 1, Math.round(el.scrollLeft / (w + 12)))))
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  const stall = HELD[active]
  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <RecipientChip compact />
      </div>
      <h2 className="mb-4 text-[22px] font-semibold tracking-tight text-mono-900 dark:text-mono-50">Pay with</h2>

      <div ref={track} className="snap-x -mx-5 flex gap-3 overflow-x-auto px-[11%] pb-2">
        {HELD.map((s, i) => (
          <div
            key={s.key}
            className="snap-center spring w-[78%] shrink-0 transition-[transform,opacity]"
            style={{ transform: `scale(${i === active ? 1 : 0.92})`, opacity: i === active ? 1 : 0.6 }}
          >
            <MiniPass stall={s} height={220} hideAmount>
              <div>
                <p className="text-xs font-medium opacity-90">Balance</p>
                <p className="tabular text-[34px] font-semibold leading-none tracking-tight">{s.amount}</p>
                <div className="mt-2 flex items-center justify-between">
                  <span className="text-xs opacity-90">{s.count === 1 ? '1 voucher' : `${s.count} vouchers`}</span>
                  {s.expiring && <ExpiryTag text={s.expiring} onBanner />}
                </div>
              </div>
            </MiniPass>
          </div>
        ))}
      </div>

      <div className="mt-3 mb-8 flex justify-center gap-1.5" aria-hidden>
        {HELD.map((s, i) => (
          <span
            key={s.key}
            className="spring h-1.5 rounded-full bg-mono-900 transition-[width,opacity] dark:bg-mono-50"
            style={{ width: i === active ? 18 : 6, opacity: i === active ? 0.9 : 0.2 }}
          />
        ))}
      </div>

      <PrimaryButton>
        Pay from {stall.name} <ArrowRight className="h-4 w-4" aria-hidden />
      </PrimaryButton>
    </div>
  )
}

// ── Home: the same pile ─────────────────────────────────────────────────────

/*
  The customer home with the swipe deck replaced by the pile, so Home and Send are one
  object: the card you see on Home is the card you pick when paying. Balance and the two
  big actions stay where they are. Tapping a stall lifts it like on Send and offers the two
  things Home is for: pay with it, or visit the stall. No voucher list here (owner's call):
  the stall page keeps that detail.
*/
function HomeConcept({ initial, query: initialQuery }: { initial?: string; query?: string }) {
  const [open, setOpen] = useState<string | null>(initial ?? null)
  const { query, setQuery, stalls } = useStallFilter(initialQuery)
  const eur = HELD.filter((s) => s.currency === '€').reduce((t, s) => t + s.figure, 0)
  const ngn = HELD.filter((s) => s.currency === '₦').reduce((t, s) => t + s.figure, 0)
  const chosen = stalls.find((s) => s.key === open)

  return (
    <div>
      {!open && (
        <>
          <div className="mb-5 pt-2">
            <p className="text-sm text-mono-500">Total balance</p>
            <p className="tabular text-amount text-mono-900 dark:text-mono-50">€{eur.toFixed(2)}</p>
            {ngn > 0 && <p className="tabular text-sm text-mono-500">+ ₦{ngn.toLocaleString()}</p>}
          </div>
          <div className="mb-7 grid grid-cols-2 gap-3">
            <button type="button" className="pressable flex items-center justify-center gap-2 rounded-2xl bg-mono-900 py-3.5 font-semibold text-white dark:bg-mono-50 dark:text-mono-900">
              <ScanLine className="h-5 w-5" aria-hidden /> Scan
            </button>
            <button type="button" className="pressable flex items-center justify-center gap-2 rounded-2xl bg-white py-3.5 font-semibold text-mono-900 ring-1 ring-mono-200 dark:bg-mono-900 dark:text-mono-50 dark:ring-mono-800">
              <QrCode className="h-5 w-5" aria-hidden /> Receive
            </button>
          </div>
        </>
      )}

      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-[22px] font-semibold tracking-tight text-mono-900 dark:text-mono-50">
          {open ? (chosen?.name ?? 'Stall') : 'Your stalls'}
        </h2>
        {open ? (
          <button type="button" onClick={() => setOpen(null)} className="pressable inline-flex items-center gap-1 text-sm font-medium text-mono-500">
            <X className="h-4 w-4" aria-hidden /> Close
          </button>
        ) : (
          <span className="text-sm text-mono-500">{HELD.length}</span>
        )}
      </div>

      {!open && <FindField query={query} onQuery={setQuery} />}
      <StallPile stalls={stalls} open={open} onOpen={setOpen} query={query} />

      {chosen && (
        <div className="spring mt-2 space-y-3 transition-opacity">
          <div className="grid grid-cols-2 gap-3">
            <button type="button" className="pressable flex items-center justify-center gap-2 rounded-2xl bg-mono-900 py-3.5 font-semibold text-white dark:bg-mono-50 dark:text-mono-900">
              <Send className="h-4 w-4" aria-hidden /> Pay with it
            </button>
            <button type="button" className="pressable flex items-center justify-center gap-2 rounded-2xl bg-white py-3.5 font-semibold text-mono-900 ring-1 ring-mono-200 dark:bg-mono-900 dark:text-mono-50 dark:ring-mono-800">
              <Store className="h-4 w-4" aria-hidden /> Visit stall
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Today's customer home, for comparison: balance, actions, one swipeable card at a time. */
function CurrentHome() {
  const s = HELD[0]
  return (
    <div>
      <div className="mb-6 rounded-2xl bg-white p-5 dark:bg-mono-900">
        <p className="text-sm text-mono-500">Total balance</p>
        <p className="text-amount text-mono-900 dark:text-mono-50">€{HELD.filter((x) => x.currency === '€').reduce((t, x) => t + x.figure, 0).toFixed(2)}</p>
      </div>
      <div className="mb-6 grid grid-cols-2 gap-3">
        <div className="flex items-center justify-center gap-2 rounded-xl bg-mono-900 py-3 font-medium text-white"><ScanLine className="h-5 w-5" /> Scan</div>
        <div className="flex items-center justify-center gap-2 rounded-xl border border-mono-300 py-3 font-medium"><QrCode className="h-5 w-5" /> Receive</div>
      </div>
      <MiniPass stall={s} height={225} />
      <p className="mt-2 text-center text-sm text-mono-500">{s.count} vouchers</p>
      <p className="mt-1 text-center text-xs text-mono-400">1 of {HELD.length} · swipe for the next</p>
    </div>
  )
}

// ── Today's screen, for comparison ─────────────────────────────────────────

function CurrentScreen() {
  return (
    <div>
      <p className="mb-4 text-sm text-mono-500">‹ Cancel</p>
      <h1 className="text-2xl font-semibold text-mono-900 dark:text-mono-50">Which voucher?</h1>
      <p className="mb-6 text-sm text-mono-500">Send to {RECIPIENT.name}</p>
      <div className="space-y-2">
        {HELD.map((s) => (
          <div key={s.key} className="flex items-center justify-between rounded-2xl bg-white p-4 dark:bg-mono-900">
            <div className="min-w-0">
              <p className="truncate font-medium text-mono-900 dark:text-mono-50">{s.name}</p>
              <p className="truncate text-xs text-mono-500">{s.handle}</p>
              <p className="text-sm text-mono-500">
                {s.amount} · {s.count === 1 ? '1 voucher' : `${s.count} vouchers`}
              </p>
            </div>
            <ChevronRight className="h-5 w-5 text-mono-400" />
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Lab shell ──────────────────────────────────────────────────────────────

const CONCEPTS = {
  current: { label: 'Today', render: () => <CurrentScreen /> },
  'home-today': { label: 'Home today', render: () => <CurrentHome /> },
  home: {
    label: 'Home · pile',
    render: (open?: string) => <HomeConcept initial={open} query={new URLSearchParams(window.location.search).get('q') ?? undefined} />,
  },
  wallet: { label: 'A · Wallet', render: (open?: string) => <WalletConcept initial={open} query={new URLSearchParams(window.location.search).get('q') ?? undefined} /> },
  handoff: { label: 'B · Handoff', render: () => <HandoffConcept /> },
  carousel: { label: 'C · Carousel', render: () => <CarouselConcept /> },
} as const

type ConceptKey = keyof typeof CONCEPTS

export function SendPickerLab() {
  const params = new URLSearchParams(window.location.search)
  const initial = (params.get('v') as ConceptKey) in CONCEPTS ? (params.get('v') as ConceptKey) : 'wallet'
  const [v, setV] = useState<ConceptKey>(initial)
  const bare = params.has('bare')

  return (
    <div className="lab min-h-screen bg-mono-50 dark:bg-black">
      <style>{LAB_CSS}</style>
      {!bare && (
        <nav className="sticky top-0 z-[100] border-b border-white/40 bg-white/70 backdrop-blur-xl dark:border-white/10 dark:bg-black/60">
          <div className="mx-auto flex max-w-md gap-1 p-2">
            {(Object.keys(CONCEPTS) as ConceptKey[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setV(k)}
                className={`pressable flex-1 rounded-full px-2 py-1.5 text-xs font-medium ${
                  v === k ? 'bg-mono-900 text-white dark:bg-mono-50 dark:text-mono-900' : 'text-mono-600'
                }`}
              >
                {CONCEPTS[k].label}
              </button>
            ))}
          </div>
        </nav>
      )}
      <div className="mx-auto max-w-md p-5" key={v}>
        {v === 'wallet' || v === 'home' ? CONCEPTS[v].render(params.get('open') ?? undefined) : CONCEPTS[v].render()}
      </div>
    </div>
  )
}
