import { describe, it, expect } from 'vitest'

import { toContent, toRow } from '../txRecords'
import {
  buildCashbackTransaction,
  buildIssueTransaction,
  buildPaymentTransaction,
  toTransaction,
} from '../transactions'
import type { TransactionRow } from '@imani/wallet-storage'

/**
 * The rows a device would have written itself, one per writer in the app.
 *
 * `received` has no builder — it is written by imani-apps' `tokenRedemption.js`
 * (`_buildReceiveTransactionRow`), and that shape is reproduced here on purpose:
 * it is the row a merchant's redemption actually is, and the one that used to
 * vanish on logout.
 */
const received = {
  id: 'received:9a79fa249ca599ced49ee39957503fd5',
  txId: 'received:9a79fa249ca599ced49ee39957503fd5',
  type: 'received',
  direction: 'in',
  timestamp: 1786891362412,
  amount: 1200,
  unit: 'GBP',
  decimals: 2,
  merchantId: 'bb'.repeat(32),
  counterparty: 'aa'.repeat(32),
  voucherId: '71fa3948-0f65-4b54-b1eb-09d19a01e210',
  tokenId: '9a79fa249ca599ced49ee39957503fd5',
  memo: 'Market shop',
} as unknown as TransactionRow

const payment = buildPaymentTransaction({
  tokenId: '95867a5a515d3fc9fd8fa203b4c25225',
  amount: 50,
  unit: 'GBP',
  decimals: 2,
  merchantId: '99'.repeat(32),
  merchantName: 'Kofi',
  voucherId: 'df8f2cbe-1111-2222-3333-444455556666',
  memo: 'Tomatoes',
  at: 1786891362412,
})

const issued = buildIssueTransaction({
  voucherId: 'df8f2cbe-1111-2222-3333-444455556666',
  amount: 2500,
  unit: 'XOF',
  decimals: 0,
  recipientPubkey: 'cc'.repeat(32),
  memo: 'Voucher issued',
  expiresAt: 1789483362,
  at: 1786891362412,
})

describe('toContent / toRow', () => {
  it.each([
    ['received', received],
    ['payment', payment],
    ['issued', issued],
  ])('round-trips a %s row through a record unchanged', (_name, row) => {
    const before = toTransaction(row)
    const after = toTransaction(toRow(before.id, toContent(before)))

    // Timestamps go over the wire in seconds, as everything nostr does, so a row
    // comes back rounded down to its second. Everything else must survive
    // untouched — this is the assertion that a restored history is the same
    // history, not an approximation of it.
    expect(after).toEqual({ ...before, at: Math.floor(before.at / 1000) * 1000 })
  })

  it('carries the face value, not the sats amount', () => {
    // The trap: a NIP-60 record's `amount` is the backing token amount, while a
    // row's `amount` is the face value. Reading `amount` on the way back
    // restores the wrong money and it looks entirely plausible on screen.
    const content = toContent(toTransaction(received))

    expect(content.face_value).toBe(1200)
    expect(content.amount).toBe(0)
    expect(toTransaction(toRow(received.id, content)).amount).toBe(1200)
  })

  it('reads the face value back from `amount` if that is all a record has', () => {
    // Tolerating a record written by something that followed NIP-60 literally.
    const row = toRow('received:abc', { type: 'received', direction: 'in', amount: 750 })

    expect(toTransaction(row).amount).toBe(750)
  })

  it('keeps no token, and nothing else spendable, in the record', () => {
    // The whole safety argument for putting the ledger on a relay: the money
    // never goes with it, by shape rather than by a filter someone can forget.
    const withToken = { ...received, token: 'cashuBpGFteCJodHRwczovL21pbnQ' } as TransactionRow
    const serialised = JSON.stringify(toContent(toTransaction(withToken)))

    expect(serialised).not.toContain('cashu')
    expect(JSON.parse(serialised)).not.toHaveProperty('token')
  })

  it('keeps the voucher expiry, which NIP-60 has no slot for', () => {
    expect(toContent(toTransaction(issued)).expires_at).toBe(1789483362)
  })

  it('preserves the type, because direction is derived from it', () => {
    // `toTransaction` derives direction from type — a payment stored as 'in' is
    // an incoming arrow on money that left. Losing `type` on restore would flip
    // every payment in the history.
    expect(toTransaction(toRow(payment.id, toContent(toTransaction(payment)))).direction).toBe('out')
    expect(toTransaction(toRow(received.id, toContent(toTransaction(received)))).direction).toBe(
      'in',
    )
  })

  it('keeps the cashback id and claim code, which nothing else can give back', () => {
    // The code went onto a paper receipt and the id is the only handle the
    // status endpoint answers to. A restored row missing either is a cashback
    // the merchant can neither read back nor ever check again.
    const cashback = buildCashbackTransaction({
      cashbackId: 'cb-77',
      claimCode: 'A1B2C3',
      amount: 500,
      unit: 'XAF',
      decimals: 0,
      at: 1786891362412,
    })
    const after = toTransaction(toRow(String(cashback.id), toContent(toTransaction(cashback))))

    expect(after.cashbackId).toBe('cb-77')
    expect(after.claimCode).toBe('A1B2C3')
  })

  it('keeps a Cashlink\u2019s voucher validity, which dates the voucher once it is claimed', () => {
    const cashback = buildCashbackTransaction({
      cashbackId: 'cb-79',
      claimCode: 'A1B2C5',
      amount: 500,
      unit: 'XAF',
      decimals: 0,
      at: 1786891362412,
      voucherValidityDays: 0,
    })
    const after = toTransaction(toRow(String(cashback.id), toContent(toTransaction(cashback))))

    expect(after.voucherValidityDays).toBe(0)
  })

  /** A second device gets the cashback's voucher id and warrant back, so it lists and verifies it too (#144). */
  it('restores a cashback voucher id and warrant on another device', () => {
    // Arrange
    const cashback = buildCashbackTransaction({
      cashbackId: 'cb-78',
      claimCode: 'A1B2C4',
      voucherId: 'v-cb-78',
      amount: 500,
      unit: 'XAF',
      decimals: 0,
      at: 1786891362412,
      issuanceWarrant: '{"form":"merchant"}',
    })

    // Act
    const after = toTransaction(toRow(String(cashback.id), toContent(toTransaction(cashback))))

    // Assert
    expect(after.voucherId).toBe('v-cb-78')
    expect(after.issuanceWarrant).toBe('{"form":"merchant"}')
    expect(after.type).toBe('cashback')
  })

  it('restores under the id the writer used, so a re-restore overwrites', () => {
    // Rows are keyed on their own id. If a restore invented one, logging in
    // twice would double the history instead of rewriting it.
    expect(toRow(received.id, toContent(toTransaction(received))).id).toBe(received.id)
    expect(toRow(issued.id, toContent(toTransaction(issued))).id).toBe('issued:' + issued.voucherId)
  })
})


describe('issuance evidence survives the relay round trip', () => {
  // `toContent` is a FIXED WHITELIST, and that is what makes this worth a
  // test rather than an assumption. These fields were written to IndexedDB and
  // silently dropped from the relay copy - the copy that survives a wiped
  // device, which is exactly when someone wants to audit a stall's history. A
  // merchant restoring their records would have found every row reading
  // `unwarranted`, indistinguishable from a stall that never authorised
  // anything.
  const WARRANT = JSON.stringify({
    form: 'merchant',
    sale_total: 2500,
    face_decimals: 0,
    unit: 'XOF',
    nonce: 'sale-nonce-1',
    sig: 'ab'.repeat(64),
  })
  const ATTESTATION = JSON.stringify({
    customer: 'dd'.repeat(32),
    stall: 'ee'.repeat(32),
    paid: 2500,
    decimals: 0,
    unit: 'XOF',
    nonce: 'sale-nonce-1',
    sig: 'cd'.repeat(64),
  })

  const warranted = buildIssueTransaction({
    voucherId: 'df8f2cbe-1111-2222-3333-444455556666',
    amount: 834,
    unit: 'XOF',
    decimals: 0,
    recipientPubkey: 'cc'.repeat(32),
    at: 1786891362412,
    issuanceWarrant: WARRANT,
    saleVoucherIds: ['v-a', 'v-b', 'v-c'],
    cashAttestation: ATTESTATION,
  })

  it('carries the warrant to the relay and back', () => {
    const restored = toRow(warranted.id, toContent(toTransaction(warranted)))

    expect((restored as { issuanceWarrant?: string }).issuanceWarrant).toBe(WARRANT)
  })

  it('carries the sibling ids, so a restored history can still find a sale', () => {
    // Without these a recovered row cannot answer "which coupons came from
    // this sale", which is the question asked when one is handed back.
    const restored = toRow(warranted.id, toContent(toTransaction(warranted)))

    expect((restored as { saleVoucherIds?: readonly string[] }).saleVoucherIds)
      .toEqual(['v-a', 'v-b', 'v-c'])
  })

  it('carries the customer attestation', () => {
    // Signed once, at a counter, and recoverable from nowhere else.
    const restored = toRow(warranted.id, toContent(toTransaction(warranted)))

    expect((restored as { cashAttestation?: string }).cashAttestation).toBe(ATTESTATION)
  })

  it('leaves a row without evidence unchanged', () => {
    // Every row written before this shipped. Absent must stay absent rather
    // than becoming an empty string that reads as present-but-broken.
    const restored = toRow(issued.id, toContent(toTransaction(issued)))

    expect((restored as { issuanceWarrant?: string }).issuanceWarrant).toBeUndefined()
    expect((restored as { cashAttestation?: string }).cashAttestation).toBeUndefined()
  })

  it('carries a partly delivered sale\'s expected and delivered totals (#462)', () => {
    const partial = buildIssueTransaction({
      voucherId: 'v-partial',
      amount: 20_000,
      unit: 'EUR',
      decimals: 2,
      recipientPubkey: 'cc'.repeat(32),
      at: 1786891362412,
      issuanceWarrant: WARRANT,
      saleTotalMinor: 100_000,
      deliveredMinor: 20_000,
    })
    const restored = toTransaction(toRow(partial.id, toContent(toTransaction(partial))))
    expect(restored.saleTotalMinor).toBe(100_000)
    expect(restored.deliveredMinor).toBe(20_000)

    // A complete sale files neither, and an old row restores without them.
    const whole = buildIssueTransaction({
      voucherId: 'v-whole', amount: 500, unit: 'EUR', decimals: 2, at: 1,
      recipientPubkey: 'cc'.repeat(32),
      saleTotalMinor: 500, deliveredMinor: 500,
    })
    expect(toTransaction(whole).saleTotalMinor).toBeUndefined()
    expect(toTransaction(toRow(issued.id, toContent(toTransaction(issued)))).deliveredMinor)
      .toBeUndefined()
  })
})

describe('till attribution survives the relay round trip (#160 phase 6, F2)', () => {
  // A restored stall read every till sale as "Your device": `toContent` had no
  // `terminal_pubkey`, and `toTransaction` never read `terminalPubkey` back at all.
  const TILL = 'ab'.repeat(32)
  const tillSale = buildIssueTransaction({
    voucherId: 'aa11bb22-1111-2222-3333-444455556666',
    amount: 400,
    unit: 'EUR',
    decimals: 2,
    recipientPubkey: 'cc'.repeat(32),
    at: 1786891362412,
    terminalPubkey: TILL,
  })

  it('reads the till back from a local row', () => {
    expect(toTransaction(tillSale).terminalPubkey).toBe(TILL)
  })

  it('carries terminal_pubkey to the relay and back', () => {
    const content = toContent(toTransaction(tillSale))
    expect((content as { terminal_pubkey?: string }).terminal_pubkey).toBe(TILL)
    expect(toTransaction(toRow(tillSale.id, content)).terminalPubkey).toBe(TILL)
  })

  it('carries a cashback issued on a till too', () => {
    const cashback = buildCashbackTransaction({
      cashbackId: 'cb-1', claimCode: 'ABCD', amount: 100, unit: 'EUR', decimals: 2, at: 1, terminalPubkey: TILL,
    })
    expect(toTransaction(toRow(cashback.id, toContent(toTransaction(cashback)))).terminalPubkey).toBe(TILL)
  })

  it("leaves the owner's own sale unattributed", () => {
    const restored = toTransaction(toRow(issued.id, toContent(toTransaction(issued))))
    expect(restored.terminalPubkey).toBeUndefined()
  })
})
