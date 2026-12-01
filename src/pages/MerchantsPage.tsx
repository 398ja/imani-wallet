import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { QrCode, ScanLine, Send, Store } from 'lucide-react'

import { Button, Screen, Panel } from '../components/ui'
import { FindField, PassPile, PileHeading, type PileItem } from '../components/ui/PassPile'
import { usePileFilter } from '../hooks/usePileFilter'
import { ExpiryBanner } from '../components/ui/ExpiryBanner'
import { expiredCount, soonestExpiring } from '../lib/couponExpiry'
import { runExpiryReminders } from '../lib/expiryReminders'
import { useExpiryClock } from '../hooks/useExpiryReminders'
import { useBranding } from '../hooks/useBranding'
import type { VoucherRow } from '@imani/wallet-storage'
import { listTransactions, listVouchers, onWalletChanged } from '../lib/wallet'
import { toMerchants, totalFaceValue, walletTotals, withPastMerchants, type Merchant } from '../lib/merchants'
import { toTransaction } from '../lib/transactions'
import { formatFace, UNKNOWN_STALL } from '../lib/format'
import { PastDueBanner } from '../components/MonthlyPaymentNotices'

/**
 * Home: what this customer holds in total, the merchants it came from, and the
 * two things they can do with it.
 */
export function MerchantsPage({ pubkey = '' }: { pubkey?: string }) {
  const navigate = useNavigate()
  const [merchants, setMerchants] = useState<Merchant[] | null>(null)
  // The stored rows too (#265): the deck's expiry cue, the banner and the expired note read them.
  const [rows, setRows] = useState<VoucherRow[]>([])
  // Badges, the banner and the expired note are functions of the clock (#265).
  const clock = useExpiryClock()
  useEffect(() => {
    if (pubkey && clock > 0) runExpiryReminders(pubkey, rows)
  }, [clock, pubkey, rows])

  useEffect(() => {
    // Coupons AND history: a merchant you have spent everything with still belongs
    // on this list, because it is the only route to the record of what you spent.
    const load = async () => {
      const [rows, txs] = await Promise.all([listVouchers(), listTransactions()])
      setRows(rows)
      // Home is the first screen an opened wallet shows, so the reminder pass runs here too
      // (#265). Deduped by id, so the app-level hook and this never file one twice.
      if (pubkey) runExpiryReminders(pubkey, rows)
      setMerchants(withPastMerchants(toMerchants(rows), txs.map(toTransaction)))
    }
    load()
    // WalletStorage broadcasts on every write, including coupons arriving by DM
    // while this screen is open, so the list stays live without polling.
    return onWalletChanged(load)
  }, [pubkey])

  /*
    One card per stall, for the pile. Each card fetches its own branding (seeded from what
    this device already knows, so names show on the first frame); only the figures are here.
  */
  const items = useMemo<PileItem[]>(
    () =>
      (merchants ?? []).map((m) => ({
        key: m.pubkey,
        pubkey: m.pubkey,
        fallbackName: m.name,
        total: totalFaceValue(m),
        unit: m.groups[0]?.unit ?? '',
        decimals: m.groups[0]?.decimals ?? 0,
        count: m.voucherCount,
        expiring: soonestExpiring(rows, m.pubkey)?.state,
      })),
    // `clock` so a badge crosses into "today" without a wallet write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [merchants, rows, clock],
  )
  const { query, setQuery, shown, findable } = usePileFilter(items)
  const [open, setOpen] = useState<string | null>(null)
  const lifted = open ? items.find((i) => i.key === open) : undefined

  // One figure per currency. Adding EUR to SAT would be a confident lie, so a
  // second unit gets its own line rather than being folded into the first.
  const totals = merchants ? walletTotals(merchants) : []
  const [primary, ...rest] = totals
  const expired = expiredCount(rows)

  return (
    <Screen>
      {!lifted && (
        <>
      {/* Monthly payments: a failed instalment, learned on load (there is no push). */}
      {pubkey && <PastDueBanner buyerPubkey={pubkey} />}
      {/* No name-and-handle heading: the app header carries both on every
          screen, so the handle a customer gives out to be paid is already up
          there — printing it again here was the same two lines twice. */}
      <Panel className="mb-6 p-5">
        <p className="text-sm text-mono-500">Total balance</p>
        <p className="text-amount text-mono-900 dark:text-mono-50">
          {primary ? formatFace(primary.minor, primary) : formatFace(0, undefined)}
        </p>
        {rest.map((total) => (
          <p key={total.unit} className="text-sm text-mono-500">
            + {formatFace(total.minor, total)}
          </p>
        ))}
        {/* #265: an expired coupon leaves the balance, as it always did, but no longer silently. */}
        {expired > 0 && (
          <p className="mt-1 text-xs text-mono-500">
            {expired === 1
              ? '1 expired voucher is not counted.'
              : `${expired} expired vouchers are not counted.`}
          </p>
        )}
      </Panel>

      {pubkey && <ExpiryBanner pubkey={pubkey} rows={rows} />}

      <div className="mb-6 grid grid-cols-2 gap-3">
        <Button size="lg" onClick={() => navigate('/scan')}>
          <ScanLine className="mr-2 h-5 w-5" /> Scan
        </Button>
        <Button size="lg" variant="outline" onClick={() => navigate('/receive')}>
          <QrCode className="mr-2 h-5 w-5" /> Receive
        </Button>
      </div>

      {merchants?.length === 0 && (
        <p className="rounded-2xl bg-mono-100 p-5 text-center text-sm text-mono-500 dark:bg-mono-900">
          When a merchant sends you vouchers, they show up here.
        </p>
      )}
        </>
      )}

      {/*
        The same pile Send picks from, so a stall looks the same on both. Tapping a
        card lifts it in place (the balance and actions step aside) and offers the
        two things Home is for. Its vouchers are listed on the stall's own page.
      */}
      {items.length > 0 && (
        <>
          {lifted ? (
            <LiftedHeading item={lifted} onClose={() => setOpen(null)} />
          ) : (
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-[22px] font-semibold tracking-tight text-mono-900 dark:text-mono-50">Your stalls</h2>
              <span className="text-sm tabular-nums text-mono-500">{items.length}</span>
            </div>
          )}
          {findable && !lifted && <FindField query={query} onQuery={setQuery} count={items.length} />}
          <PassPile items={shown} open={open} onOpen={setOpen} query={query} />
          {lifted && (
            <div className="grid grid-cols-2 gap-3">
              <Button size="lg" className="whitespace-nowrap" onClick={() => navigate(`/send?from=${lifted.pubkey}`)} disabled={lifted.total <= 0}>
                <Send className="mr-2 h-5 w-5" aria-hidden /> Pay with it
              </Button>
              <Button size="lg" variant="outline" className="whitespace-nowrap" onClick={() => navigate(`/merchants/${lifted.pubkey}`)}>
                <Store className="mr-2 h-5 w-5" aria-hidden /> Visit stall
              </Button>
            </div>
          )}
        </>
      )}
    </Screen>
  )
}

/** The lifted stall's name over its card, as the stall names itself. */
function LiftedHeading({ item, onClose }: { item: PileItem; onClose: () => void }) {
  const { branding } = useBranding(item.pubkey)
  return <PileHeading onClose={onClose}>{branding?.organizationName || item.fallbackName || UNKNOWN_STALL}</PileHeading>
}
