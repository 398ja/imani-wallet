import { useId, useRef, type KeyboardEvent } from 'react'

/**
 * A segmented control: one choice out of a few, each showing what picking it would show.
 *
 * Radio-group semantics (`role="radiogroup"`, `role="radio"`, `aria-checked`) with a roving
 * tabindex, so Tab lands on the chosen segment and the arrow keys move the choice, as a native
 * radio group does. Home and End jump to the ends.
 *
 * The selected surface is one indicator that slides between segments rather than each segment
 * repainting, so the eye follows the choice to where it went. It moves on `transform` only,
 * with a critically damped curve (no overshoot: nothing was flung), and under reduced motion it
 * simply appears in place. Press feedback is on pointer-down via `press-row`.
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly { value: T; label: string; count?: number }[]
  value: T
  onChange: (next: T) => void
}) {
  const labelId = useId()
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const index = Math.max(0, options.findIndex((o) => o.value === value))

  const move = (to: number) => {
    const n = (to + options.length) % options.length
    onChange(options[n].value)
    refs.current[n]?.focus()
  }
  const onKey = (e: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    if (step !== undefined) move(index + step)
    else if (e.key === 'Home') move(0)
    else if (e.key === 'End') move(options.length - 1)
    else return
    e.preventDefault()
  }

  return (
    <div className="flex items-center gap-3">
      <span id={labelId} className="w-16 shrink-0 text-xs font-medium uppercase tracking-wide text-mono-500">
        {label}
      </span>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        onKeyDown={onKey}
        className="relative flex min-w-0 flex-1 rounded-xl bg-mono-100 p-0.5 dark:bg-mono-800"
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0.5 left-0.5 rounded-[10px] bg-mono-50 shadow-sm ring-1 ring-mono-900/5 transition-transform duration-300 ease-[cubic-bezier(0.25,1,0.5,1)] motion-reduce:transition-none dark:bg-mono-600 dark:ring-0"
          style={{
            width: `calc((100% - 0.25rem) / ${options.length})`,
            transform: `translateX(${index * 100}%)`,
          }}
        />
        {options.map((o, i) => {
          const on = i === index
          return (
            <button
              key={o.value}
              ref={(el) => {
                refs.current[i] = el
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onChange(o.value)}
              className={`press-row relative z-10 flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[10px] px-2 py-1.5 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mono-900 dark:focus-visible:ring-mono-50 ${
                on ? 'font-semibold text-mono-900 dark:text-mono-50' : 'font-medium text-mono-500'
              }`}
            >
              <span className="truncate">{o.label}</span>{' '}
              {o.count !== undefined && <span className="text-xs tabular-nums text-mono-500">{o.count}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** A small, quiet label on a list row. */
export function Tag({ children }: { children: React.ReactNode }) {
  return (
    <span
      data-tag
      className="inline-flex items-center rounded-md bg-mono-100 px-1.5 py-px text-[0.6875rem] font-medium leading-4 tracking-[0.01em] text-mono-600 dark:bg-mono-800 dark:text-mono-300"
    >
      {children}
    </span>
  )
}

/** A row's tags, on their own line under its title. Renders nothing when there are none. */
export function TagList({ children }: { children: React.ReactNode }) {
  const items = (Array.isArray(children) ? children : [children]).filter(Boolean)
  if (items.length === 0) return null
  return <span className="mt-1 flex gap-1">{items}</span>
}

/**
 * The filter area between a list's heading and the list: the segmented controls grouped tight,
 * then any further control (a switch) a step apart, so proximity says which belong together.
 */
export function FilterArea({ controls, children }: { controls: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="mb-4 space-y-3">
      <div className="space-y-2">{controls}</div>
      {children}
    </div>
  )
}

/** The one empty-state line for a filtered list that has rows, just none matching. */
export const NO_MATCH = 'Nothing matches these filters.'
