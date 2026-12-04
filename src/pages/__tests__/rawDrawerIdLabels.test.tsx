/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

/**
 * ADR 0021: the raw drawer names the two voucher ids for what they are. The issuance UUID is the
 * "Voucher id", the wallet's `sha256(token)` row key is the "Token fingerprint". Nothing is
 * called "Issuance id" any more.
 */

const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))

vi.mock('../../lib/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wallet')>()),
  getTransactionRow: async (id: string) => h.rows.find((r) => r.id === id) ?? null,
  listTransactions: async () => h.rows,
  onWalletChanged: () => () => {},
  recheckCashbackRowOnOpen: async () => {},
}))

const { TransactionPage } = await import('../RecordDetailPages')

const FINGERPRINT = 'f'.repeat(64)
const UUID = '0b9f1f5e-6c3c-4f43-9a63-2f1d6b2f8a10'
const RX = { id: 'received:t1', txId: 'received:t1', type: 'received', timestamp: 1_000, amount: 300, unit: 'EUR', decimals: 2, tokenId: FINGERPRINT, voucherId: UUID }

const open = (id: string) =>
  render(
    <MemoryRouter initialEntries={[`/transaction/${encodeURIComponent(id)}`]}>
      <Routes>
        <Route path="/transaction/:id" element={<TransactionPage />} />
      </Routes>
    </MemoryRouter>,
  )

afterEach(() => cleanup())

/** The value printed beside a drawer label. */
const valueOf = (label: string) => screen.getByText(label).parentElement?.lastElementChild?.textContent

describe('the raw drawer ids', () => {
  it('labels the token id "Token fingerprint" and the issuance id "Voucher id"', async () => {
    // Arrange
    h.rows = [RX]

    // Act
    open(RX.id)
    await screen.findByText('Token fingerprint')

    // Assert
    expect(valueOf('Token fingerprint')).toBe(FINGERPRINT)
    expect(valueOf('Voucher id')).toBe(UUID)
    expect(screen.queryByText('Issuance id')).toBeNull()
  })
})
