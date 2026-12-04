/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

import { HomeTotal } from '../HomeTotal'
import { homeTotalKey } from '../../lib/homeTotal'
import type { UnitTotal } from '../../lib/merchants'

const ME = 'e'.repeat(64)
const EUR: UnitTotal = { unit: 'EUR', decimals: 2, minor: 1250 }
const USD: UnitTotal = { unit: 'USD', decimals: 2, minor: 900 }
const NGN: UnitTotal = { unit: 'NGN', decimals: 2, minor: 500 }

function setReducedMotion(reduce: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: reduce && query.includes('reduce'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }))
}

const figure = () => screen.getByTestId('home-total-figure').textContent

beforeEach(() => {
  localStorage.clear()
  setReducedMotion(false)
})
afterEach(cleanup)

describe('HomeTotal', () => {
  it('one currency: caption, symbol figure, code chip without glyph, tap does nothing', () => {
    render(<HomeTotal pubkey={ME} totals={[EUR]} />)
    expect(screen.getByText('Total')).toBeTruthy()
    expect(figure()).toBe('€12.50')
    expect(screen.getByTestId('home-total-chip').textContent).toBe('EUR')
    const button = screen.getByRole('button')
    expect(button.getAttribute('aria-label')).toBe('Total €12.50')
    fireEvent.click(button)
    expect(figure()).toBe('€12.50')
  })

  it('no coupons: a zero figure, not a skeleton', () => {
    render(<HomeTotal pubkey={ME} totals={[]} />)
    expect(figure()).toBe('0')
  })

  it('multi-currency: cycles on click, Enter and Space, and wraps round', () => {
    render(<HomeTotal pubkey={ME} totals={[EUR, USD, NGN]} />)
    const button = screen.getByRole('button')
    expect(figure()).toBe('€12.50')
    fireEvent.click(button)
    expect(figure()).toBe('$9.00')
    fireEvent.keyDown(button, { key: 'Enter' })
    expect(figure()).toBe('₦5.00')
    fireEvent.keyDown(button, { key: ' ' })
    expect(figure()).toBe('€12.50')
  })

  it('chip: shows the code with a switch glyph at 2+ currencies, and follows the tap', () => {
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    const chip = () => screen.getByTestId('home-total-chip').textContent
    expect(chip()).toBe('EUR⇅')
    fireEvent.click(screen.getByRole('button'))
    expect(chip()).toBe('USD⇅')
  })

  it('a11y: aria-label names the amount and the next currency, announced politely', () => {
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    const button = screen.getByRole('button')
    expect(button.getAttribute('aria-label')).toBe('Total €12.50, tap for USD')
    fireEvent.click(button)
    expect(button.getAttribute('aria-label')).toBe('Total $9.00, tap for EUR')
    expect(button.getAttribute('aria-live')).toBe('polite')
  })

  it('remembers the selected currency per user', () => {
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    fireEvent.click(screen.getByRole('button'))
    expect(localStorage.getItem(homeTotalKey(ME))).toBe('USD')
    cleanup()
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    expect(figure()).toBe('$9.00')
    cleanup()
    // Another user on the same device starts at their own first currency.
    render(<HomeTotal pubkey={'f'.repeat(64)} totals={[EUR, USD]} />)
    expect(figure()).toBe('€12.50')
  })

  it('a remembered currency the wallet no longer holds falls back to the first', () => {
    localStorage.setItem(homeTotalKey(ME), 'GBP')
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    expect(figure()).toBe('€12.50')
  })

  it('cross-fades the new figure in, and not under reduced motion', () => {
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByTestId('home-total-figure').firstElementChild?.className).toContain('total-fade')
    cleanup()
    setReducedMotion(true)
    render(<HomeTotal pubkey={ME} totals={[EUR, USD]} />)
    act(() => fireEvent.click(screen.getByRole('button')))
    expect(screen.getByTestId('home-total-figure').firstElementChild?.className ?? '').not.toContain('total-fade')
  })

  it('loading: a skeleton the size of the figure, busy', () => {
    const { container } = render(<HomeTotal pubkey={ME} totals={null} />)
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy()
    expect(container.querySelector('.animate-pulse')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('terminal: hidden', () => {
    const { container } = render(<HomeTotal pubkey={ME} totals={[EUR]} terminal />)
    expect(container.innerHTML).toBe('')
  })
})
