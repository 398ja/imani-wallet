import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { ChevronsRight, Loader2 } from 'lucide-react'

import { cn } from '../../lib/utils'

/*
 * The control for every action that moves money or vouchers out of a wallet.
 *
 * A button is one stray tap from a send that cannot be undone. Here the thumb has to carry
 * the handle all the way to the right end of the track; let go anywhere short and it springs
 * back and nothing happens. A plain tap on the handle does nothing either.
 *
 * Assistive technology still gets an ordinary control: the handle is a real <button> named
 * by `label`, and a click that did not come from a pointer (a screen reader's double tap,
 * Enter or Space on a keyboard, `click()` in a test) carries `detail === 0` and confirms.
 * Those are deliberate by nature; it is the stray touch this exists to stop.
 */

interface SwipeToConfirmProps {
  /** The action, e.g. "Send", "Pay". The accessible name, and the word after "Swipe to". */
  label: string
  /** Shown instead of the prompt while the action runs ("Sending…"). */
  busyLabel?: string
  busy?: boolean
  /** Replaces the whole prompt, for a state that is neither ready nor busy ("Still going through"). */
  prompt?: string
  disabled?: boolean
  onConfirm: () => void
  className?: string
  'aria-describedby'?: string
}

const HANDLE = 48
const INSET = 4
/** How close to the end counts as the end, in px. A thumb rarely lands on the last pixel. */
const END_SLOP = 6

export function SwipeToConfirm({
  label,
  busyLabel,
  busy,
  prompt: promptOverride,
  disabled,
  onConfirm,
  className,
  ...aria
}: SwipeToConfirmProps) {
  const track = useRef<HTMLDivElement>(null)
  const drag = useRef<{ startX: number; from: number } | null>(null)
  const [x, setXState] = useState(0)
  // Mirrors `x` for the release handler, which must see the last move even before React re-renders.
  const xNow = useRef(0)
  const setX = (v: number) => {
    xNow.current = v
    setXState(v)
  }
  const [dragging, setDragging] = useState(false)
  const [wasBusy, setWasBusy] = useState(busy)
  // The track's travel, measured when a drag starts (refs cannot be read while rendering).
  const [travel, setTravel] = useState(0)

  const max = () => Math.max(0, (track.current?.clientWidth ?? 0) - HANDLE - INSET * 2)
  const locked = disabled || busy

  // The action finished (or failed) and the parent is ready again: the handle goes home.
  // Adjusted during render, React's pattern for state that follows a prop.
  if (busy !== wasBusy) {
    setWasBusy(busy)
    if (!busy) setXState(0)
  }

  const confirm = () => {
    setX(max())
    try {
      navigator.vibrate?.(12)
    } catch {
      // Not every browser lets a page buzz; the movement is the feedback anyway.
    }
    onConfirm()
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (locked) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { startX: e.clientX, from: xNow.current }
    setTravel(max())
    setDragging(true)
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (!d) return
    setX(Math.min(max(), Math.max(0, d.from + e.clientX - d.startX)))
  }
  const onPointerEnd = () => {
    if (!drag.current) return
    drag.current = null
    setDragging(false)
    if (xNow.current >= max() - END_SLOP) confirm()
    else setX(0)
  }

  const progress = travel > 0 ? x / travel : 0
  const prompt = promptOverride ?? (busy ? (busyLabel ?? `${label}…`) : `Swipe to ${label.toLowerCase()}`)

  return (
    <div
      ref={track}
      className={cn(
        'relative h-14 w-full select-none overflow-hidden rounded-full bg-mono-900 dark:bg-mono-50',
        locked && !busy && 'opacity-40',
        className,
      )}
    >
      {/* The filled part behind the handle, so the swipe reads as filling the track. */}
      <div
        aria-hidden
        className="absolute inset-y-0 left-0 rounded-full bg-white/15 dark:bg-black/10"
        style={{
          width: x + HANDLE + INSET * 2,
          transition: dragging ? 'none' : 'width 320ms cubic-bezier(0.2, 0.9, 0.3, 1)',
        }}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 flex items-center justify-center pl-12 text-base font-semibold text-white dark:text-mono-900"
        style={{ opacity: busy ? 1 : 1 - progress * 1.4 }}
      >
        {prompt}
      </span>
      <button
        type="button"
        aria-label={promptOverride ?? (busy && busyLabel ? busyLabel : label)}
        aria-describedby={aria['aria-describedby']}
        disabled={locked}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        // Only a click with no pointer behind it confirms (see the module note).
        onClick={(e) => {
          if (!locked && e.detail === 0) confirm()
        }}
        className="absolute flex touch-none items-center justify-center rounded-full bg-white text-mono-900 shadow-md outline-none focus-visible:ring-2 focus-visible:ring-mono-400 disabled:cursor-not-allowed dark:bg-mono-900 dark:text-mono-50"
        style={{
          top: INSET,
          left: INSET,
          width: HANDLE,
          height: HANDLE,
          transform: `translateX(${x}px)`,
          // Tracks the thumb 1:1 while held; springs home (or to the end) when let go.
          transition: dragging ? 'none' : 'transform 320ms cubic-bezier(0.2, 0.9, 0.3, 1)',
        }}
      >
        {busy ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden /> : <ChevronsRight className="h-5 w-5" aria-hidden />}
      </button>
    </div>
  )
}
