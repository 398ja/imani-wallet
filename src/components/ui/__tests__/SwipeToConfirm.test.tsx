/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { SwipeToConfirm } from '../SwipeToConfirm'

afterEach(cleanup)

// jsdom has no PointerEvent, so fireEvent's pointer events would carry no clientX.
if (!('PointerEvent' in window)) {
  class PointerEventShim extends MouseEvent {
    pointerId: number
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 0
    }
  }
  ;(window as unknown as { PointerEvent: typeof PointerEventShim }).PointerEvent = PointerEventShim
}

// jsdom has no layout: give the track a phone's width, so the handle has 300px - 56px to travel.
function draw(onConfirm = vi.fn(), props: Partial<Parameters<typeof SwipeToConfirm>[0]> = {}) {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 300 })
  render(<SwipeToConfirm label="Send" onConfirm={onConfirm} {...props} />)
  return { onConfirm, handle: screen.getByRole('button') }
}

const drag = (el: HTMLElement, dx: number) => {
  el.setPointerCapture = () => {}
  fireEvent.pointerDown(el, { clientX: 10, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 10 + dx, pointerId: 1 })
  fireEvent.pointerUp(el, { clientX: 10 + dx, pointerId: 1 })
}

describe('SwipeToConfirm', () => {
  it('prompts "Swipe to send"', () => {
    draw()
    expect(screen.getByText('Swipe to send')).toBeTruthy()
  })

  it('a tap does nothing', () => {
    const { onConfirm, handle } = draw()
    fireEvent.click(handle, { detail: 1 })
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('a swipe that stops short springs back and does nothing', () => {
    const { onConfirm, handle } = draw()
    drag(handle, 150)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(handle.style.transform).toBe('translateX(0px)')
  })

  it('a swipe all the way to the right confirms', () => {
    const { onConfirm, handle } = draw()
    drag(handle, 400)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('a click with no pointer behind it (screen reader, keyboard) confirms', () => {
    const { onConfirm, handle } = draw()
    fireEvent.click(handle, { detail: 0 })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('disabled: neither a swipe nor a click confirms', () => {
    const { onConfirm, handle } = draw(vi.fn(), { disabled: true })
    drag(handle, 400)
    fireEvent.click(handle, { detail: 0 })
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('busy: shows the busy label', () => {
    draw(vi.fn(), { busy: true, busyLabel: 'Sending…' })
    expect(screen.getByText('Sending…')).toBeTruthy()
  })
})
