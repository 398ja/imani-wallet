/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ClaimedPie } from '../ClaimedPie'
import { claimedPercent, pieExpiry, wedgePath } from '../../../lib/claimedPie'

afterEach(cleanup)

const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 28, 12)

describe('claimedPercent', () => {
  it('is the claimed share of face value, rounded', () => {
    expect(claimedPercent(400, 1000)).toBe(40)
    expect(claimedPercent(650, 1000)).toBe(65)
  })
  it('clamps to 0..100', () => {
    expect(claimedPercent(-5, 1000)).toBe(0)
    expect(claimedPercent(1500, 1000)).toBe(100)
  })
  it('never rounds a partial claim to an end', () => {
    expect(claimedPercent(1, 1000)).toBe(1)
    expect(claimedPercent(999, 1000)).toBe(99)
    expect(claimedPercent(1000, 1000)).toBe(100)
  })
  it('reads 0 for zero or broken inputs', () => {
    expect(claimedPercent(5, 0)).toBe(0)
    expect(claimedPercent(Number.NaN, 1000)).toBe(0)
    expect(claimedPercent(5, Number.POSITIVE_INFINITY)).toBe(0)
  })
})

describe('pieExpiry: the badge thresholds, not new ones', () => {
  it('is fine with no expiry, or more than 7 days out', () => {
    expect(pieExpiry(undefined, NOW)).toEqual({ tone: 'fine', words: 'no expiry' })
    expect(pieExpiry(NOW + 30 * DAY, NOW)).toEqual({ tone: 'fine', words: 'expires in 30 days' })
  })
  it('is soon inside the week', () => {
    expect(pieExpiry(NOW + 3 * DAY, NOW)).toEqual({ tone: 'soon', words: 'expires in 3 days' })
    expect(pieExpiry(NOW + 7 * DAY, NOW).tone).toBe('soon')
  })
  it('is urgent on the last day and once expired', () => {
    expect(pieExpiry(NOW + 5 * 3_600_000, NOW)).toEqual({ tone: 'urgent', words: 'expires in 5 hours' })
    const gone = pieExpiry(NOW - DAY, NOW)
    expect(gone.tone).toBe('urgent')
    expect(gone.words).toMatch(/^expired /)
  })
})

describe('wedgePath', () => {
  it('draws nothing at 0 and a closed disc at 100', () => {
    expect(wedgePath(0)).toBe('')
    expect(wedgePath(100)).toMatch(/A.*A.*Z$/)
  })
  it('uses the large arc only past half', () => {
    expect(wedgePath(25)).toContain(' 0 0 1 ')
    expect(wedgePath(75)).toContain(' 0 1 1 ')
  })
  it('ends a quarter at 3 o\u2019clock', () => {
    expect(wedgePath(25)).toBe('M8 8L8 3A5 5 0 0 1 13 8Z')
  })
})

describe('ClaimedPie', () => {
  it('names itself for screen readers', () => {
    render(<ClaimedPie percent={40} />)
    expect(screen.getByRole('img', { name: '40% claimed' })).toBeTruthy()
  })
  it('clamps out-of-range input', () => {
    render(<ClaimedPie percent={250} />)
    expect(screen.getByRole('img', { name: '100% claimed' })).toBeTruthy()
    cleanup()
    render(<ClaimedPie percent={-3} />)
    expect(screen.getByRole('img', { name: '0% claimed' }).querySelector('path')).toBeNull()
  })
  it('keeps the ring neutral mono, in light and dark', () => {
    const { container } = render(<ClaimedPie percent={50} tone="urgent" />)
    const svg = container.querySelector('svg')!
    expect(svg.getAttribute('class')).toContain('text-mono-400')
    expect(svg.getAttribute('class')).toContain('dark:text-mono-500')
    expect(svg.getAttribute('class')).toContain('h-4 w-4')
    expect(container.querySelector('circle')!.getAttribute('stroke')).toBe('currentColor')
  })
  it.each([
    ['fine', 'text-green-600', 'dark:text-green-400'],
    ['soon', 'text-amber-600', 'dark:text-amber-400'],
    ['urgent', 'text-red-600', 'dark:text-red-400'],
  ] as const)('fills the wedge for %s', (tone, light, dark) => {
    const { container } = render(<ClaimedPie percent={50} tone={tone} />)
    const path = container.querySelector('path')!
    expect(path.getAttribute('fill')).toBe('currentColor')
    expect(path.getAttribute('class')).toContain(light)
    expect(path.getAttribute('class')).toContain(dark)
    expect(container.querySelector('svg')!.getAttribute('data-tone')).toBe(tone)
  })

  // Review: with 0% claimed there is no wedge, so an expired voucher would lose its red. The ring carries it.
  it('an urgent voucher with nothing claimed still shows red, on the ring', () => {
    const { container } = render(<ClaimedPie percent={0} tone="urgent" />)
    expect(container.querySelector('path')).toBeNull()
    expect(container.querySelector('circle')!.getAttribute('class')).toContain('text-red-600')
  })

  it('a fine or soon ring stays neutral', () => {
    for (const tone of ['fine', 'soon'] as const) {
      const { container, unmount } = render(<ClaimedPie percent={0} tone={tone} />)
      expect(container.querySelector('circle')!.getAttribute('class') ?? '').not.toMatch(/text-(red|amber|green)/)
      unmount()
    }
  })

  it('explains itself on hover with the same words as its accessible name', () => {
    const { container } = render(<ClaimedPie percent={40} tone="soon" label="40% claimed, expires in 3 days" />)
    expect(container.querySelector('svg > title')!.textContent).toBe('40% claimed, expires in 3 days')
    expect(container.querySelector('svg')!.getAttribute('aria-label')).toBe('40% claimed, expires in 3 days')
  })
})
