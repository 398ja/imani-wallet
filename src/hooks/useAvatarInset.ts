import { useLayoutEffect, useRef, useState } from 'react'

/**
 * How far right of `ref`'s own column the header avatar starts, in px.
 *
 * The key-backup icon sits LEFT of the avatar and comes and goes (not while the profile loads,
 * never on a terminal), so the avatar's left edge is not a constant. Measured from the DOM
 * (`data-header-avatar`) rather than guessed, and re-measured when the header's left group
 * changes size or the window resizes. Header itself is untouched apart from that marker.
 */
export function useAvatarInset<T extends HTMLElement>(deps: unknown[] = []) {
  const ref = useRef<T>(null)
  const [inset, setInset] = useState(0)

  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current
      const avatar = document.querySelector<HTMLElement>('[data-header-avatar]')
      if (!el || !avatar) return
      const current = Number.parseFloat(el.style.marginLeft || '0') || 0
      const base = el.getBoundingClientRect().left - current
      setInset(Math.max(0, Math.round(avatar.getBoundingClientRect().left - base)))
    }
    measure()
    window.addEventListener('resize', measure)
    const group = document.querySelector('[data-header-avatar]')?.parentElement
    const ro = typeof ResizeObserver !== 'undefined' && group ? new ResizeObserver(measure) : null
    if (ro && group) ro.observe(group)
    return () => {
      window.removeEventListener('resize', measure)
      ro?.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  return { ref, inset }
}
