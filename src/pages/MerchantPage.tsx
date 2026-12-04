import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams, Link } from 'react-router-dom'
import { Send } from 'lucide-react'

import {
  Button,
  Screen,
  BackLink,
  ListSection,
  SeeAll,
  EmptyRow,
  Centered,
  SkeletonLine,
  HistoryListItem,
} from '../components/ui'
import { listVouchers, transactionsWith, onWalletChanged, walletIsOpen } from '../lib/wallet'
import { findMerchantWithHistory, couponsFor, totalFaceValue, type Merchant } from '../lib/merchants'
import { OPEN_H, PileCard } from '../components/ui/PassPile'
import { countVouchers } from '../lib/voucherCount'
import { soonestExpiring } from '../lib/couponExpiry'
import { StallExpiryCue } from '../components/ui/ExpiryBadge'
import { useExpiryClock } from '../hooks/useExpiryReminders'
import { EMPTY_BRANDING, type MerchantBranding } from '../lib/pass'
import { useBranding } from '../hooks/useBranding'
import { fetchMerchantRecord, type MerchantProfile } from '../lib/merchant'
import { LocationMap } from '../components/LocationMap'
import { StallBadges } from '../components/StallBadges'
import { CouponCodeAction, MerchantActions } from '../components/MerchantActions'
import { StallMonthlyLine } from '../components/MonthlyPaymentNotices'
import { checkoutCodesEnabled } from '../lib/checkoutCodePorts'
import type { WalletTransaction } from '../lib/transactions'
import { entryKey, groupHistory } from '../lib/historyGroups'

/** How many transactions the summary list shows before deferring to a full page. */
const PREVIEW = 3

/**
 * One stall: who they are, what you can buy, and whatever you already have.
 *
 * ## This used to require a relationship, and that was the wrong shape
 *
 * The page was built from the customer's own coupons and history, and a visitor
 * holding neither was turned away with "No vouchers from this merchant." That
 * reads as an edge case and is actually the DEFAULT: every stall a customer has
 * not bought from yet, including the one whose QR they just scanned off a stall
 * sign. The person a purchase page exists for was the one person it refused.
 *
 * So the relationship is now a SECTION rather than a precondition. The stall's
 * identity comes first because it is how someone knows they scanned the right
 * sign, buying comes second because it is why they are here, and the coupons and
 * history appear underneath when there are any.
 *
 * ## What a stranger can actually see
 *
 * More than one would guess, because the stall record is already public: a
 * kind-30078 `imani:merchant` event is PLAINTEXT and readable over an
 * unauthenticated relay query, carrying the location, the description, the
 * categories and now `acceptsCards`. The kind-0 profile carries name and
 * picture the same way.
 *
 * `merchantBranding` tries the gateway first with `credentials: 'include'` and
 * falls back to the relay, so an unauthenticated visitor gets the relay answer
 * or `EMPTY_BRANDING`. That is why every branded field below is optional in
 * fact and not merely in type: a stranger's page must still be a page when the
 * only leg they can reach is the relay.
 */
export function MerchantPage({ viewerPubkey }: { viewerPubkey?: string }) {
  const { pubkey = '' } = useParams()
  const navigate = useNavigate()
  const [merchant, setMerchant] = useState<Merchant | null | undefined>(undefined)
  const [couponCount, setCouponCount] = useState(0)
  // #265: this stall's soonest coupon inside the week, for the cue under its card.
  const [soonest, setSoonest] = useState<ReturnType<typeof soonestExpiring>>(undefined)
  const clock = useExpiryClock()
  const [transactions, setTransactions] = useState<WalletTransaction[]>([])
  // One line per payment in the preview too, so it agrees with the full list.
  const entries = useMemo(() => groupHistory(transactions), [transactions])
  /*
    Seeded from the stall name this device has already seen, so arriving at a
    stall you hold coupons from names it immediately rather than after a kind-0
    round trip. `loading` is only true the first time this stall is ever seen.
  */
  const { branding: fetched, loading: loadingIssuer } = useBranding(pubkey)
  const branding = fetched ?? EMPTY_BRANDING
  const [record, setRecord] = useState<MerchantProfile | null | undefined>(undefined)

  useEffect(() => {
    const load = async () => {
      // A visitor with no wallet reaches this page by design — that is the
      // whole point of a QR on a stall sign. `listVouchers` goes through
      // `getWallet`, which THROWS when no store is open, so the relationship
      // half is skipped rather than attempted. Not a try/catch: an exception
      // here would be indistinguishable from a real storage failure.
      if (!walletIsOpen()) {
        setMerchant(null)
        setCouponCount(0)
        setTransactions([])
        return
      }
      const [rows, history] = await Promise.all([listVouchers(), transactionsWith(pubkey)])
      // Through the history too, or a merchant whose coupons are all spent bounces
      // off the `merchant === null` branch below with "No coupons from this
      // merchant." — over a screen whose whole other half is the history with them.
      setMerchant(findMerchantWithHistory(rows, history, pubkey) ?? null)
      // Rows, not merchant.groups[].vouchers — only the row carries token_id, and
      // that is what addresses a coupon's detail screen. Counted as VOUCHERS, so a voucher
      // filed as several rows is "1 voucher" here as on its list (voucherCount.ts).
      setCouponCount(countVouchers(couponsFor(rows, pubkey)))
      setSoonest(soonestExpiring(rows, pubkey))
      setTransactions(history)
    }
    load()
    // Same guard as `load`: `onWalletChanged` goes through `getWallet` too, and
    // threw on a visitor's mount, which blanked this page for everyone without a
    // session (the shop-sign QR case, and #280's logged-out Buy).
    return walletIsOpen() ? onWalletChanged(load) : undefined
  }, [pubkey, clock])

  useEffect(() => {
    // A SECOND record, and it has to be: the stall's own kind-30078 carries the
    // location and whether they take cards, while `branding` above is their
    // kind-0 profile. Neither carries the other's fields, so there is no one
    // fetch that answers both.
    //
    // `fetchMerchantRecord`, NOT `refreshMerchant` — that one ends in
    // `saveMerchant`, so browsing three shops would leave three foreign stall
    // records in this device's localStorage, which `clearMerchant` at logout
    // never removes. Their record is not ours to keep.
    let cancelled = false

    /*
     * A DEADLINE, because the page now waits for this before rendering
     * anything.
     *
     * `fetchMerchantRecord` never rejects, but it can hang: the relay query
     * underneath has no timeout of its own, and a customer holding twenty
     * coupons would sit on "Loading…" forever over a stall record they do not
     * need. That is a regression this screen introduced by gating render on a
     * second fetch, so the timeout belongs here rather than in the fetch.
     *
     * Resolving to null means no map and no Buy button, which is the same
     * degradation as an unreachable stall, and it fails CLOSED.
     */
    const withDeadline = Promise.race([
      fetchMerchantRecord(pubkey),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
    ])

    withDeadline
      .then((m) => {
        if (!cancelled) setRecord(m)
      })
      // A stall we cannot reach is still a stall. Losing the map and the Buy
      // button is the smallest possible degradation, and it degrades CLOSED:
      // no record means no card offer, never an offer we cannot honour.
      .catch(() => {
        if (!cancelled) setRecord(null)
      })
    return () => {
      cancelled = true
    }
  }, [pubkey])

  // Both loads must land before the page can tell "no relationship" apart from
  // "not loaded yet". Rendering earlier would flash a stranger's view at
  // somebody who holds twenty coupons.
  if (merchant === undefined || record === undefined) return <Centered>Loading…</Centered>

  // A key with no coupons, no history, and no stall record is not a stall at
  // all. Saying so beats rendering an empty profile for a mistyped npub.
  if (merchant === null && record === null) {
    return <Centered>No stall found for this address.</Centered>
  }

  const name = branding.organizationName
  const acceptsCards = record?.acceptsCards === true
  const isSelf = viewerPubkey !== undefined && viewerPubkey === pubkey
  const codesOn = checkoutCodesEnabled()

  return (
    <Screen>
      <BackLink to="/" label="Merchants" />

      {merchant !== null ? (
        <div className="mb-6">
          {/* The same card the pile on Home shows, so a tap there carries it over. */}
          <Link to={`/merchants/${pubkey}/vouchers`} className="pressable block">
            <PileCard
              item={{
                key: pubkey,
                pubkey,
                fallbackName: merchant.name,
                total: totalFaceValue(merchant),
                unit: merchant.groups[0]?.unit ?? '',
                decimals: merchant.groups[0]?.decimals ?? 0,
                count: couponCount,
                expiring: soonest?.state,
              }}
              height={OPEN_H}
            />
          </Link>
          <p className="mt-2 text-center text-sm text-mono-500">Tap the card to see your vouchers</p>
          <StallExpiryCue soonest={soonest} />
        </div>
      ) : (
        <StallHeader
          branding={branding}
          loading={loadingIssuer}
          description={record?.storeDescription}
        />
      )}

      {/* What the stall offers, at a glance, for a customer and a stranger alike. */}
      <div className="-mt-2 mb-6">
        <StallBadges pubkey={pubkey} record={record} nip05={branding.nip05} />
      </div>

      <div className="mb-6 grid gap-3">
        {/* Buy and Pay side by side, always drawn, disabled with a reason
            when unavailable (#280). `acceptsCards` is still the gate for Buy
            and still fails closed: imani-merchant is self-scoped, so the
            stall's published flag is the only thing a stranger can ask, and an
            unreachable record means no card offer.

            The owner viewing their own stall gets the same note as their
            public profile instead: buying from yourself charges your own
            Stripe account for a coupon you already back. */}
        {isSelf ? (
          <p className="text-center text-sm text-mono-500">This is how your stall looks to a shopper.</p>
        ) : (
          <MerchantActions pubkey={pubkey} acceptsCards={acceptsCards} viewerPubkey={viewerPubkey} />
        )}
        {!isSelf && <StallMonthlyLine buyerPubkey={viewerPubkey} stallPubkey={pubkey} />}

        {/* Send and Coupon code, one row down and quieter. Send is a different errand from
            Pay: Pay hands this stall its own coupon back at the till, Send gives one to a
            friend. Coupon code (#402) turns this stall's coupons into a code for its online
            shop, drawn whenever the feature is on and disabled with the reason when the stall
            has no shop: the shopper learns what the stall offers instead of finding nothing.
            It took the place of Share, which handed over a handle few people used. Send is
            hidden with nothing to send, as before, and neither is shown on your own stall. */}
        {!isSelf && (couponCount > 0 || codesOn) && (
          <div className={couponCount > 0 && codesOn ? 'grid grid-cols-2 gap-3' : 'grid'}>
            {couponCount > 0 && (
              <Button size="md" variant="outline" onClick={() => navigate(`/send?from=${pubkey}`)}>
                <Send className="mr-2 h-5 w-5" /> Send
              </Button>
            )}
            {codesOn && <CouponCodeAction pubkey={pubkey} sellsOnline={Boolean(record?.onlineShop)} viewerPubkey={viewerPubkey} />}
          </div>
        )}
      </div>

      {/* Renders nothing when the stall has no location, which is the common
          case for a trader who moves around. Named with the merchant's own
          name when we have one, so the heading reads "Find Marlow Books"
          rather than a pronoun for a stall the customer just opened. */}
      <LocationMap location={record?.location} label={name} className="mb-6" />

      {/* Only for someone who has a history to show. An empty state is worth
          rendering for a customer whose list could fill up, and is noise to a
          stranger who has never dealt with this stall. */}
      {merchant !== null && (
        <ListSection
          title="Transactions"
          action={
            // Counted in entries, as the page behind it counts them (#106):
            // "See all 5" over a page that says "4 entries" reads as a bug.
            entries.length > PREVIEW ? (
              <SeeAll to={`/merchants/${pubkey}/transactions`} count={entries.length} />
            ) : undefined
          }
        >
          {entries.length === 0 ? (
            <EmptyRow>Nothing yet.</EmptyRow>
          ) : (
            entries.slice(0, PREVIEW).map((entry) => <HistoryListItem key={entryKey(entry)} entry={entry} />)
          )}
        </ListSection>
      )}
    </Screen>
  )
}

/**
 * Who this stall is, for somebody who holds nothing of theirs.
 *
 * Deliberately not a `Pass`. A pass shows a balance and opens a coupon list,
 * and both would be lies here: there is no balance and there is nothing behind
 * the tap. What a stranger needs is the same thing the sign outside gave them —
 * a name and a face — so they can tell they are in the right place.
 *
 * Every field is allowed to be missing. An unbranded stall reachable only over
 * the relay still gets a usable page, which is the point of not requiring the
 * gateway leg.
 */
function StallHeader({
  branding,
  loading,
  description,
}: {
  branding: MerchantBranding
  /** The stall's kind-0 has not arrived. See `useBranding`. */
  loading?: boolean
  description?: string
}) {
  const name = branding.organizationName
  return (
    <div className="mb-6 text-center">
      {branding.bannerUrl && (
        <img
          src={branding.bannerUrl}
          alt=""
          /* `rounded-2xl` matches the Pass a customer with coupons sees in this
             same slot, so the two states of this page are the same shape rather
             than two designs. */
          className="mb-4 h-28 w-full rounded-2xl object-cover"
          loading="lazy"
        />
      )}
      {branding.logoUrl && (
        <img
          src={branding.logoUrl}
          alt=""
          /* A ring rather than a border: it sits outside the image, so a logo
             with a light edge still reads as a distinct object against the
             page. Pulled up over the banner when there is one, which is the
             arrangement every profile in the world uses and therefore the one
             nobody has to learn. */
          className={`mx-auto h-16 w-16 rounded-full object-cover ring-1 ring-mono-200 dark:ring-mono-800 ${
            branding.bannerUrl ? '-mt-12 mb-3 bg-mono-50 dark:bg-mono-950' : 'mb-3'
          }`}
          loading="lazy"
        />
      )}
      {/* Tightened tracking and leading, both size-specific. The fallback is
          deliberately plain: "This stall" is what an unbranded stall is, and
          inventing something friendlier would be putting words in their mouth. */}
      <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.02em]">
        {/* "This stall" is the right thing to say about a stall that published
            no name — it is honest and final. It is the WRONG thing to say while
            we are still asking, because it will be replaced a second later by a
            real name, and a heading that rewrites itself reads as a glitch. */}
        {name ?? (loading ? <SkeletonLine text="text-[22px]" width="mx-auto w-40" /> : 'This stall')}
      </h1>
      {loading && !branding.nip05 ? (
        <span className="mt-1 block">
          <SkeletonLine text="text-[15px]" width="mx-auto w-28" />
        </span>
      ) : branding.nip05 ? (
        <p className="mt-1 text-[15px] text-mono-500">{branding.nip05}</p>
      ) : null}
      {description && (
        <p className="mx-auto mt-3 max-w-prose text-[15px] leading-relaxed text-mono-500">
          {description}
        </p>
      )}
    </div>
  )
}
