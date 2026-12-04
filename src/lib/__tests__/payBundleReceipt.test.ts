/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest'
import type { VoucherRow } from '@imani/wallet-storage'

import { backfillBundleReceipts, BUNDLE_RECEIPT_RETENTION_MS, sendVouchers } from '../pay'

// Spec 049 x #552: a payment sent as an atomic bundle gets ONE payer receipt, on the bundle's row.
const stubs = vi.hoisted(() => ({
  wallet: {} as Record<string, unknown>,
  api: {} as Record<string, unknown>,
  rows: [] as unknown[],
  txs: [] as Record<string, unknown>[],
  order: [] as string[],
  captured: [] as Record<string, unknown>[],
  capture: null as null | ((input: Record<string, unknown>) => Promise<string>),
  receiptFor: new Set<string>(),
}))
vi.mock('../wallet', () => ({
  getWallet: () => stubs.wallet,
  listVouchers: async () => stubs.rows,
  listTransactions: async () => stubs.txs,
  notifyWalletChanged: () => {},
}))
vi.mock('../legacyBridge', () => ({ legacyApi: async () => stubs.api }))
vi.mock('../merchant', () => ({ merchantStatus: async () => 'customer' }))
vi.mock('../transferSignature', () => ({ sendTransferSignature: async () => true }))
vi.mock('../receipts', () => ({
  captureSendEvidence: async (input: Record<string, unknown>) => {
    stubs.captured.push(input)
    const outcome = stubs.capture ? await stubs.capture(input) : 'captured'
    stubs.order.push('capture')
    return outcome
  },
  receiptForTransaction: async (txId: string) => (stubs.receiptFor.has(txId) ? { txId } : null),
  installReceiptLifecycle: () => {},
  installReceiptCheckFlushOnce: () => {},
  settlePendingReceipts: async () => ({ built: 0, waiting: 0 }),
  flushReceipts: async () => {},
}))

const PAYER = 'c'.repeat(64)
const FRIEND = 'd'.repeat(64)
const ISSUER = 'f'.repeat(64)
const merchant = { pubkey: ISSUER, name: 'Hill Farm', groups: [], voucherCount: 0 }
const MINT_A = 'https://mint-a.example'
const MINT_B = 'https://mint-b.example'

const row = (id: string, face: number) =>
  ({
    token_id: id.repeat(32),
    token: `cashuB${id.repeat(30)}`,
    voucher_id: `v-${id}`,
    face_value: face,
    face_unit: 'EUR',
    face_decimals: 2,
    token_amount: face,
    amount: face,
    issuer_id: ISSUER,
    status: 'active',
  }) as unknown as VoucherRow
const trio = () => [row('1', 400), row('2', 400), row('3', 400)]

function store(rows: VoucherRow[]) {
  const held = new Map(rows.map((r) => [r.token_id, { ...r }]))
  Object.assign(stubs.wallet, {
    getVoucher: async (id: string) => held.get(id) ?? null,
    removeVoucher: async (id: string) => held.delete(id),
    saveVoucher: async (r: VoucherRow) => void held.set(r.token_id, r),
    addTransaction: async (tx: Record<string, unknown>) => void stubs.txs.push(tx),
    updateTransaction: async () => null,
  })
}

const proof = (secret: string, mint?: string, id = '00ad268c4d1f5826') => ({
  id,
  amount: 2,
  secret,
  C: '02' + 'a'.repeat(64),
  dleq: { e: 'e', s: 's', r: 'r' },
  ...(mint ? { mint } : {}),
})
/** Each part's full status: its own evidence, part 1 from another mint and keyset. */
const evidenceOf = (sendId: string) => {
  const i = Number(sendId.split('_')[1])
  return {
    status: 'COMPLETED',
    send_evidence:
      i === 1
        ? { mint: MINT_B, unit: 'EUR', proofs: [proof(`s${i}a`, undefined, '00ffffffffffffff')] }
        : { mint: MINT_A, unit: 'EUR', proofs: [proof(`s${i}a`), proof(`s${i}b`)] },
  }
}

function gateway() {
  const calls = { statusReads: [] as string[], evidenceAcks: [] as string[] }
  let body: Record<string, unknown> = {}
  const delivered = (b: Record<string, unknown>) => ({
    bundle_id: b.bundle_id,
    state: 'DELIVERED',
    parts: (b.parts as Record<string, unknown>[]).map((p, i) => ({
      part_index: i,
      send_id: `as_${i}`,
      status: 'COMPLETED',
      ...(Number(p.amount) < 400
        ? { keep_token: `cashuBkeep${'k'.repeat(30)}`, keep_face_value: 400 - Number(p.amount), is_full_send: false }
        : { is_full_send: true }),
    })),
  })
  Object.assign(stubs.api, {
    getConfig: async () => ({}),
    initiateAtomicSend: async () => { throw new Error('per-part path not expected') },
    initiateAtomicSendBundle: async (b: Record<string, unknown>) => {
      body = b
      return delivered(b)
    },
    getAtomicSendBundle: async (id: string) => delivered({ ...body, bundle_id: id, parts: body.parts ?? [{ amount: 400 }, { amount: 400 }, { amount: 200 }] }),
    getAtomicSendStatus: async (id: string) => {
      calls.statusReads.push(id)
      return evidenceOf(id)
    },
    ackKeepToken: async () => {},
    ackSendEvidence: async (id: string) => {
      stubs.order.push(`ack:${id}`)
      calls.evidenceAcks.push(id)
    },
  })
  return calls
}

const send = () => sendVouchers({ payer: PAYER, recipient: { pubkey: FRIEND }, merchant, unit: 'EUR', amount: 1000 })

beforeEach(() => {
  localStorage.clear()
  for (const k of Object.keys(stubs.api)) delete stubs.api[k]
  stubs.txs = []
  stubs.order = []
  stubs.captured = []
  stubs.capture = null
  stubs.receiptFor = new Set()
  const quiet = [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})]
  onTestFinished(() => quiet.forEach((q) => q.mockRestore()))
})

describe('payer receipt for an atomic bundle (spec 049, #552)', () => {
  it('captures ONE receipt combining every part, on the bundle row, then acks each part', async () => {
    stubs.rows = trio()
    store(trio())
    const calls = gateway()
    await send()
    await vi.waitFor(() => expect(calls.evidenceAcks).toHaveLength(3))
    expect(calls.statusReads.sort()).toEqual(['as_0', 'as_1', 'as_2'])
    expect(stubs.captured).toHaveLength(1)
    const input = stubs.captured[0]
    expect(input.txId).toBe(`sent:${'1'.repeat(32)}`)
    expect(input.payeeKey).toBe(FRIEND)
    const ev = input.sendEvidence as { unit: string; proofs: { secret: string; mint: string; id: string }[] }
    expect(ev.unit).toBe('EUR')
    expect(ev.proofs.map((p) => p.secret)).toEqual(['s0a', 's0b', 's1a', 's2a', 's2b'])
    // Each proof keeps its own mint and keyset.
    expect(ev.proofs.find((p) => p.secret === 's1a')).toMatchObject({ mint: MINT_B, id: '00ffffffffffffff' })
    expect(ev.proofs.find((p) => p.secret === 's0a')).toMatchObject({ mint: MINT_A })
    // Durable first, acks after.
    expect(stubs.order[0]).toBe('capture')
    expect(calls.evidenceAcks.sort()).toEqual(['as_0', 'as_1', 'as_2'])
  })

  it('never fails the send and never acks when the capture fails', async () => {
    stubs.rows = trio()
    store(trio())
    const calls = gateway()
    stubs.capture = async () => 'skipped'
    const result = await send()
    expect(result).toMatchObject({ delivered: 1000 })
    await vi.waitFor(() => expect(stubs.captured).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.evidenceAcks).toEqual([])
  })

  it('does not capture a partial receipt when a part cannot be read', async () => {
    stubs.rows = trio()
    store(trio())
    const calls = gateway()
    const read = stubs.api.getAtomicSendStatus as (id: string) => Promise<unknown>
    stubs.api.getAtomicSendStatus = async (id: string) => {
      if (id === 'as_1') throw new TypeError('Failed to fetch')
      return read(id)
    }
    const result = await send()
    expect(result).toMatchObject({ delivered: 1000 })
    await new Promise((r) => setTimeout(r, 20))
    expect(stubs.captured).toEqual([])
    expect(calls.evidenceAcks).toEqual([])
  })

  it('backfills a settled bundle within the gateway retention, once', async () => {
    const calls = gateway()
    const now = Date.now()
    const bundleRow = (token: string, bundleId: string, ageMs: number) => ({
      id: `sent:${token}`,
      direction: 'out',
      counterparty: FRIEND,
      bundleId,
      timestamp: now - ageMs,
      memo: 'lunch',
    })
    stubs.txs = [
      bundleRow('1'.repeat(32), 'b'.repeat(32), 60_000),
      bundleRow('2'.repeat(32), 'b'.repeat(32), 60_000),
      bundleRow('3'.repeat(32), 'a'.repeat(32), BUNDLE_RECEIPT_RETENTION_MS + 60_000), // too old
      bundleRow('4'.repeat(32), 'e'.repeat(32), 60_000), // already has a receipt
    ]
    stubs.receiptFor.add(`sent:${'4'.repeat(32)}`)
    const reads: string[] = []
    const bundleRead = stubs.api.getAtomicSendBundle as (id: string) => Promise<unknown>
    stubs.api.getAtomicSendBundle = async (id: string) => {
      reads.push(id)
      return bundleRead(id)
    }
    await backfillBundleReceipts(PAYER)
    expect(reads).toEqual(['b'.repeat(32)])
    expect(stubs.captured).toHaveLength(1)
    expect(stubs.captured[0]).toMatchObject({ payeeKey: FRIEND, memo: 'lunch' })
    expect(String(stubs.captured[0].txId)).toMatch(/^sent:/)
    expect(calls.evidenceAcks.sort()).toEqual(['as_0', 'as_1', 'as_2'])
    // Idempotent: a second sweep asks the gateway nothing.
    await backfillBundleReceipts(PAYER)
    expect(reads).toHaveLength(1)
  })
})
