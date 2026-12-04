/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import { ProfileEditPage } from '../ProfileEditPage'
import { emptyProfile, type Profile } from '../../lib/profile'

/**
 * Customer profile setup no longer asks for a website or an about line. The fields are
 * hidden, not removed: a profile that already has them keeps them on save.
 */

const signEvent = vi.fn(async (e: object) => ({ ...e, id: 'x', sig: 'y', pubkey: 'e'.repeat(64) }))
vi.mock('../../lib/nap', () => ({ getSigner: () => ({ signEvent }) }))
vi.mock('../../lib/relay', () => ({ publish: vi.fn(async () => ({ ok: 1 })) }))
vi.mock('../../lib/blossom', () => ({
  ACCEPT_ATTRIBUTE: 'image/*',
  blossomServer: () => Promise.resolve(null),
  uploadImage: vi.fn(),
}))

const existing: Profile = {
  ...emptyProfile('e'.repeat(64)),
  displayName: 'Ada',
  about: 'I like coffee',
  website: 'https://ada.example/',
  updatedAt: Date.now(),
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  signEvent.mockClear()
})

describe('customer profile edit: website and about hidden', () => {
  it('does not ask for website or about', () => {
    render(
      <MemoryRouter>
        <ProfileEditPage profile={existing} onSaved={() => {}} />
      </MemoryRouter>,
    )
    expect(screen.queryByText('Website')).toBeNull()
    expect(screen.queryByText('About')).toBeNull()
    expect(screen.queryByDisplayValue('I like coffee')).toBeNull()
  })

  it('keeps an existing website and about on save, locally and in the kind-0', async () => {
    const onSaved = vi.fn()
    render(
      <MemoryRouter>
        <ProfileEditPage profile={existing} onSaved={onSaved} />
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(signEvent).toHaveBeenCalled())
    const saved = onSaved.mock.calls.at(-1)![0] as Profile
    expect(saved.about).toBe('I like coffee')
    expect(saved.website).toBe('https://ada.example/')
    const content = JSON.parse((signEvent.mock.calls[0][0] as { content: string }).content)
    expect(content.about).toBe('I like coffee')
    expect(content.website).toBe('https://ada.example/')
  })
})
