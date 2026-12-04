import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Check,
  Clock,
  Copy,
  Globe,
  Pencil,
  Share2,
  type LucideIcon,
} from "lucide-react";
import QRCode from "qrcode";
import { nip19 } from "nostr-tools";

import { Avatar, RemoteImage, Screen, BackLink, SkeletonLine } from "../components/ui";
import { formatDate, handleLabel } from "../lib/format";
import { profileName, profileUnknown, type Profile } from "../lib/profile";
import { canShare, shareText } from "../lib/native";
import { LocationMap } from "../components/LocationMap";
import { FinishProfileStep } from "../components/FinishProfileStep";
import type { MerchantProfile } from "../lib/merchant";
import type { TermsAcceptance } from "../lib/terms";

/**
 * Your own profile, as others see it.
 *
 * Rendered straight from the local record with no fetch — the copy is refreshed
 * from the relay on login and after every save, so re-fetching here would only
 * add a spinner to a screen that already has the answer. (bottin does the same
 * for one's own profile, and fetches only when viewing someone else's.)
 *
 * Only the current user's profile. Looking at a merchant is MerchantPage's job.
 *
 * ## Why this is a card and not a bio
 *
 * It used to be the shape every app gives a profile: centred avatar, name,
 * about, and an Edit button as the loudest thing on a screen you came to read.
 * Nothing on it could be *used*, which is a strange thing to say about the one
 * screen that answers "how does money reach me".
 *
 * So it is built from the vocabulary this wallet already has for a thing you
 * hold — `Pass`: an optional strip, an identity row, and the controls that act
 * on it. Your identity is the one pass you carry that is not a coupon, and
 * where a coupon puts its balance, this puts your handle.
 *
 * The handle sits under the name as a contact card's second line rather than in
 * a labelled slot of its own: "Your address" was a word spent saying what the
 * string beneath it already looked like, on the one screen where the string is
 * the subject. The buttons under it say what it is for.
 *
 * The code is behind the QR glyph on the identity row rather than open on the
 * card. A coupon's barcode is inline because a coupon exists to be scanned; a
 * profile is a screen you also visit alone, and a permanent white slab in the
 * middle of it is the brightest thing there for the nine visits in ten where
 * nobody is holding up a camera.
 *
 * ## Shown short, shared whole
 *
 * The screen says `@song`, the same form `handleLabel` gives it everywhere else
 * in the app — every account on a deployment shares the domain, so the domain
 * is the half that identifies nobody, and under a name it reads as an email
 * address.
 *
 * What Copy, Share and the QR hand over is the FULL `song@domain`, because that
 * is the string that resolves: `/api/v1/resolve` and a scanner both need the
 * domain the short form drops. The two differ on purpose and nothing on screen
 * pretends otherwise — the word is "handle" throughout, and a handle is a name
 * for a person, not a transcription of a payload.
 *
 * It is also why the noun changes for an account with no NIP-05: what it has is
 * a key, and calling an npub a handle would be the one lie in the vocabulary.
 */
export function ProfilePage({
  profile,
  merchant,
  onFinishProfile,
}: {
  profile: Profile;
  /**
   * This user's own stall record, when they have one.
   *
   * Passed in rather than fetched: `App` already holds it (`loadMerchant` at
   * mount, refreshed on login), so a fetch here would be a second read of a
   * record this screen's parent is already watching — and it would make a
   * customer's profile do relay work to discover it has no stall.
   */
  merchant: MerchantProfile | null;
  /**
   * Claim a handle for this (logged-in) account and put the new profile into
   * the caller's state (#332). Every account must have a profile, so an older
   * record without a handle gets a way in from its own card instead of a dead
   * "no handle" line. Absent in tests that only draw the card. `terms` is the
   * Terms and Conditions acceptance the step collected (review of #358).
   */
  onFinishProfile?: (handle: string, terms: TermsAcceptance) => Promise<void>;
}) {
  const [enlarged, setEnlarged] = useState(false);
  const [finishing, setFinishing] = useState(false);
  // Only once the record has landed: a loading card is not a handle-less one.
  const canFinish =
    !!onFinishProfile && !profile.nip05 && !profileUnknown(profile);

  // Same fallback chain as Receive: accounts registered before handles existed
  // have no NIP-05, and on a dev machine nothing resolves one anyway, so the
  // npub is the address. Encoding is fallible on a malformed record.
  const npub = (() => {
    try {
      return nip19.npubEncode(profile.pubkey);
    } catch {
      return null;
    }
  })();
  const handle = profile.nip05 ?? npub;

  return (
    <Screen>
      <BackLink to="/" label="Wallet" />

      {finishing && onFinishProfile ? (
        /*
          In place of the card, not a modal over it: this is the card's own
          errand, so it happens where the card was and returns there. Handle
          only; the display name is set later in Settings, and the claim is
          #327's (`claimProfileWith`), idempotent on retry.
        */
        <div className="rounded-2xl border border-mono-200 bg-white p-5 dark:border-mono-800 dark:bg-mono-900">
          <FinishProfileStep
            intro="Every account has a handle, so people can find and pay you. Pick yours. You can add a name and photo later in Settings."
            submitLabel="Finish"
            cancelLabel="Not now"
            onCancel={() => setFinishing(false)}
            onClaim={async (h, terms) => {
              await onFinishProfile(h, terms);
              setFinishing(false);
            }}
          />
        </div>
      ) : (
        <IdentityCard
          profile={profile}
          handle={handle}
          onEnlarge={() => setEnlarged(true)}
          onFinish={canFinish ? () => setFinishing(true) : undefined}
        />
      )}

      {/*
        Share sits under the card: Copy moved onto the handle pill, so this is
        the other way to hand the handle over, where a share sheet exists.
      */}
      {handle && <ShareHandle handle={handle} />}

      {/*
        No About, even when the record carries one: this page is for being
        found and paid. The field still lives in the record and the edit page.
      */}

      {profile.website && (
        <Field icon={Globe} label="Website">
          <a
            href={profile.website}
            target="_blank"
            // noreferrer as well as noopener: the target must not be handed
            // window.opener, nor the URL of the wallet screen it came from.
            rel="noopener noreferrer"
            className="pressable break-all text-mono-900 underline decoration-mono-300 underline-offset-4 hover:decoration-mono-900 dark:text-mono-50 dark:decoration-mono-700 dark:hover:decoration-mono-50"
          >
            {profile.website}
          </a>
        </Field>
      )}

      {/*
        Where this stall trades, for a merchant looking at their own profile.

        This screen is otherwise kind-0 only — "Only the current user's profile"
        — and the location lives on the kind-30078 merchant record, so it
        arrives from `merchant` rather than `profile`. It is still the same
        person's page, and this is where they come to check what they have
        published about themselves.

        Absent for a customer, because they have no merchant record at all, and
        absent for a merchant who trades no fixed pitch. `LocationMap` returns
        null in both cases, so there is no empty row and no heading over
        nothing.

        `heading`, not `label`: both the labelled and unlabelled defaults are
        customer wording ("Find X" / "Where to find them"), and you are not a
        "them" to yourself. A page test caught that.
      */}
      <LocationMap
        location={merchant?.location}
        heading="Where you trade"
        className="mt-5"
      />

      <Field icon={Clock} label="Updated">
        <p className="text-sm text-mono-500">
          {formatDate(profile.updatedAt) ?? "—"}
        </p>
      </Field>

      {enlarged && handle && (
        <HandleDialog
          profile={profile}
          handle={handle}
          onClose={() => setEnlarged(false)}
        />
      )}
    </Screen>
  );
}

/**
 * What the screen calls this account's address, and what it shows for it.
 *
 * Two functions rather than one string because they are read in different
 * places: the noun goes in button copy, the label goes where the value would.
 */
function handleNoun(profile: Profile): string {
  // "account key", not "key" or "npub" (#324): the plain name for what is
  // copied when there is no handle. It is never printed, only copied.
  return profile.nip05 ? "handle" : "account key";
}

function handleShown(profile: Profile): string {
  // No key fragment where the handle would go (#324). Every account has a
  // handle; an older record without one says so in words.
  return profile.nip05 ? handleLabel(profile.nip05) : "No handle yet";
}

/**
 * Name over handle — the two-line block every contact card uses.
 *
 * Shared by the card and the enlarged code so the rule lives once: the handle
 * takes the name's own weight when there is no name, so the block always leads
 * with something that identifies the account and never states one thing twice.
 * Without it, a keyless account showed a truncation of its key on the line
 * above its key.
 */
function IdentityLines({
  profile,
  shown,
  className,
  onFinish,
}: {
  profile: Profile;
  shown: string;
  className?: string;
  /** Offered in place of the handle line when the account has none (#332). */
  onFinish?: () => void;
}) {
  /*
    Waiting, not nameless. `App` seeds its state with `emptyProfile` and then
    awaits the relay, so on a first login — or any login after `logout`, which
    wipes the device — this card had nothing but the npub `shown` falls back to,
    printed at the full 18px weight of a name. It is the user's OWN key on the
    page that exists to tell them who they are.

    `profileUnknown` is the same discriminator the header uses: a record that has
    been written but carries no name is a real answer (publishing no kind-0 is
    allowed) and must show the npub, so the test is `updatedAt === 0` rather than
    the absence of a name.
  */
  if (profileUnknown(profile)) {
    return (
      <div className={className} aria-busy="true">
        {/* One bar at the weight the name will take, so the card is already the
            height it will be and the controls beside it do not shift. */}
        <SkeletonLine text="text-lg font-semibold" width="w-40" />
        <SkeletonLine text="text-sm" width="w-28" />
      </div>
    );
  }

  return (
    <div className={className}>
      {profile.displayName && (
        <p className="truncate text-lg font-semibold text-mono-900 dark:text-mono-50">
          {profile.displayName}
        </p>
      )}
      {onFinish ? (
        /*
          Where the handle goes, the way to get one (#332). Not "No handle yet"
          over a link: a line that states a lack and then a control that fixes
          it is two things saying one. The control is the second line itself,
          in the handle's place, so the card reads the same shape either way.
        */
        <button
          type="button"
          onClick={onFinish}
          className="pressable -mx-1 inline-flex min-h-11 items-center self-start rounded-md px-1 text-left text-sm font-medium text-mono-900 underline decoration-mono-300 underline-offset-4 outline-none ring-mono-400 hover:decoration-mono-900 focus-visible:ring-2 dark:text-mono-50 dark:decoration-mono-700 dark:hover:decoration-mono-50"
        >
          Finish your profile
        </button>
      ) : (
        <p
          className={
            profile.displayName
              ? "break-words text-sm text-mono-500"
              : "break-words text-lg font-semibold text-mono-900 dark:text-mono-50"
          }
        >
          {shown}
        </p>
      )}
    </div>
  );
}

/**
 * Everything below the card: a glyph in a gutter, the content beside it.
 *
 * The headings this replaces — About, Website, Details — named categories, not
 * content: the prose under "About" says it is about you, and a URL announces
 * itself. A row of words in mono-500 down the page competed with the only text
 * worth reading. The glyph marks the kind of field at a glance and gives the
 * column its alignment, which is the iOS Contacts arrangement and the reason it
 * survives on a phone.
 *
 * The word is not gone, it is `sr-only`: a screen reader still hears "About",
 * because an icon with no accessible name is a decoration announced as nothing.
 * That is also the honest cost of the trade — a glyph carries less than a word,
 * so this only holds while the metaphors stay obvious ones.
 */
function Field({
  icon: Icon,
  label,
  children,
}: {
  icon: LucideIcon;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-5 flex gap-3">
      {/* mt-0.5 optically centres a 16px glyph on the first line of text
          beside it; items-start alone hangs it a shade high. */}
      <Icon
        className="mt-0.5 h-4 w-4 shrink-0 text-mono-400"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <span className="sr-only">{label}: </span>
        {children}
      </div>
    </div>
  );
}

/**
 * The card, Option A of the profile redesign: banner, face, name, and the code
 * open beneath them.
 *
 * The code used to sit behind a glyph so the page was not a white slab on the
 * visits nobody scans. The redesign trades that back: this screen is where you
 * come when someone is in front of you, so the code is the first thing under
 * your face. Tapping it still opens the large version with the face inset.
 *
 * Edit rides on the banner as a frosted chip, on the thing it edits, instead
 * of competing with the code for the identity row. `.material` gives it the
 * header's blur, and its reduced-transparency rule makes it solid.
 *
 * The handle pill is both the label for the code and the copy target: it shows
 * the short `@song` and copies the full `song@domain` that resolves.
 */
function IdentityCard({
  profile,
  handle,
  onEnlarge,
  onFinish,
}: {
  profile: Profile;
  handle: string | null;
  onEnlarge: () => void;
  onFinish?: () => void;
}) {
  const loading = profileUnknown(profile);
  const shown = handleShown(profile);
  const dataUrl = useQrCode(handle ?? "");
  const firstName = profile.displayName?.trim().split(/\s+/)[0];

  return (
    <div>
      {/* The band is drawn with or without a banner image: the Edit chip needs
          somewhere to sit, and a plain band reads as "no banner yet". */}
      <div className="relative h-28 overflow-hidden rounded-[20px] bg-mono-100 dark:bg-mono-800">
        {profile.banner && (
          <RemoteImage
            src={profile.banner}
            className="h-full w-full bg-mono-100 dark:bg-mono-800"
          />
        )}
        <Link
          to="/settings/profile"
          aria-label="Edit profile"
          // 32px chip, 44px target: the pseudo-element widens the hit area
          // without growing a chip that sits over somebody's photo.
          className="pressable material absolute right-2.5 top-2.5 flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-mono-900 shadow-sm outline-none ring-mono-400 before:absolute before:-inset-1.5 before:content-[''] focus-visible:ring-2 dark:text-mono-50"
        >
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          Edit
        </Link>
      </div>

      <div className="-mt-10 flex flex-col items-center text-center">
        <Avatar
          src={profile.picture}
          name={profileName(profile)}
          pubkey={profile.pubkey}
          loading={loading}
          framed
          size="xl"
        />
        {loading ? (
          <div className="mt-2 flex justify-center" aria-busy="true">
            <SkeletonLine text="text-lg font-semibold" width="w-40" />
          </div>
        ) : (
          profile.displayName && (
            <p className="mt-2 max-w-full truncate text-lg font-semibold tracking-[-0.01em] text-mono-900 dark:text-mono-50">
              {profile.displayName}
            </p>
          )
        )}
      </div>

      <div className="mt-4 flex flex-col items-center gap-3.5 rounded-2xl border border-mono-200 bg-white p-5 dark:border-mono-800 dark:bg-mono-900">
        {handle && (
          <button
            type="button"
            onClick={onEnlarge}
            aria-label={`Show ${handleNoun(profile)} code full size`}
            // White even in dark mode: a code scans on white, and the gutter is
            // the quiet zone, not decoration.
            className="pressable w-full max-w-[220px] rounded-xl bg-white p-2 outline-none ring-mono-400 focus-visible:ring-2"
          >
            {dataUrl ? (
              <CodeWithFace profile={profile} dataUrl={dataUrl} shown={shown} />
            ) : (
              <span className="block aspect-square w-full" />
            )}
          </button>
        )}
        {loading ? (
          <SkeletonLine text="text-sm" width="w-28" />
        ) : (
          <HandlePill
            profile={profile}
            handle={handle}
            shown={shown}
            onFinish={onFinish}
          />
        )}
        {!loading && profile.nip05 && firstName && (
          <p className="text-center text-sm text-mono-500">
            Scan to pay or find {firstName}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The handle, as a pill that copies it.
 *
 * Shows `@song`, copies `song@domain` (see the page comment). The confirmation
 * swaps in place, in the pill the finger is on, for 1.4s: opacity only, so it
 * is already the reduced-motion form. An account with no handle says so, and
 * the pill becomes "Copy account key" (#324), or the way to finish (#332).
 */
function HandlePill({
  profile,
  handle,
  shown,
  onFinish,
}: {
  profile: Profile;
  handle: string | null;
  shown: string;
  onFinish?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  if (onFinish) {
    return (
      <button
        type="button"
        onClick={onFinish}
        className="pressable inline-flex min-h-11 items-center rounded-full bg-mono-100 px-4 text-[15px] font-medium text-mono-900 outline-none ring-mono-400 focus-visible:ring-2 dark:bg-mono-800 dark:text-mono-50"
      >
        Finish your profile
      </button>
    );
  }
  if (!handle) return null;

  const hasHandle = !!profile.nip05;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(handle);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard denied. Share is the other way out, and the code still scans.
    }
  };

  return (
    <>
      {!hasHandle && <p className="text-sm text-mono-500">{shown}</p>}
      <button
        type="button"
        onClick={copy}
        aria-label={hasHandle ? `Copy handle ${shown}` : "Copy account key"}
        className="pressable inline-flex min-h-11 items-center gap-2 rounded-full bg-mono-100 py-2 pl-4 pr-2 text-[15px] font-medium text-mono-900 outline-none ring-mono-400 focus-visible:ring-2 dark:bg-mono-800 dark:text-mono-50"
      >
        <span>{hasHandle ? shown : "Copy account key"}</span>
        <span className="grid h-7 w-7 place-items-center rounded-full bg-white dark:bg-mono-700">
          {copied ? (
            <Check className="swap-in h-[15px] w-[15px]" aria-hidden="true" />
          ) : (
            <Copy className="h-[15px] w-[15px]" aria-hidden="true" />
          )}
        </span>
      </button>
      {/* The capsule: announced politely, shown for as long as the check. */}
      <span aria-live="polite" className="-mt-2 h-4 text-xs font-medium text-mono-500">
        {copied && <span className="swap-in">Copied</span>}
      </span>
    </>
  );
}

/**
 * The code with the account's face in the middle of it.
 *
 * The face is the point: a code held up across a counter is anonymous, and the
 * person on the other side is being asked to trust that it is yours before they
 * can read a single character of it. The avatar answers that at arm's length,
 * from the same record the name above it comes from.
 *
 * It is only safe because a QR carries its own redundancy: `useQrCode` asks for
 * error-correction level H, which recovers 30% of the symbol, and the face plus
 * its white gutter covers about a quarter of the width — well inside that, and
 * away from the three finder squares in the corners. Grow the avatar and the
 * code stops scanning, silently, on somebody else's phone.
 *
 * The white gutter is not decoration either: modules touching the avatar would
 * be read as part of it.
 */
function CodeWithFace({
  profile,
  dataUrl,
  shown,
  className,
}: {
  profile: Profile;
  dataUrl: string;
  shown: string;
  className?: string;
}) {
  return (
    <div className={`relative ${className ?? ""}`}>
      <img src={dataUrl} alt={`QR code for ${shown}`} className="w-full" />
      {/* aria-hidden: the code above already names whose it is, and the badge
          would otherwise announce "Merchant" in the middle of it. */}
      <span
        className="absolute inset-0 flex items-center justify-center"
        aria-hidden="true"
      >
        <span className="rounded-full bg-white p-1.5">
          <Avatar
            src={profile.picture}
            name={profileName(profile)}
            pubkey={profile.pubkey}
            size="lg"
          />
        </span>
      </span>
    </div>
  );
}

/**
 * Share: the other way to hand somebody a handle that is not a camera. Copy
 * lives on the handle pill now. Renders only where the share API exists, and
 * falls back to the clipboard when the sheet could not open.
 */
function ShareHandle({ handle }: { handle: string }) {
  if (!canShare()) return null;
  const share = async () => {
    if (!(await shareText(handle))) {
      await navigator.clipboard?.writeText(handle).catch(() => undefined);
    }
  };
  return (
    <div className="mt-3 flex">
      <button type="button" onClick={share} className={ACTION}>
        <Share2 className="h-4 w-4" aria-hidden="true" />
        Share
      </button>
    </div>
  );
}

const ACTION =
  "pressable flex min-h-11 flex-1 items-center justify-center gap-2 rounded-2xl border border-mono-200 text-sm font-medium text-mono-900 outline-none ring-mono-400 focus-visible:ring-2 dark:border-mono-800 dark:text-mono-50";

/**
 * The code, big enough to scan across a counter, with who it belongs to.
 *
 * The name and handle come with it because this is the one view where the
 * screen is turned away from its owner: the person reading it is looking at a
 * code and a face, and the two lines are how they check they are paying the
 * right person before they scan.
 *
 * A native `<dialog>`: the top layer, the backdrop, focus containment, Escape
 * and the returned focus all come from the platform. A hand-rolled overlay
 * would get at least three of those wrong.
 */
function HandleDialog({
  profile,
  handle,
  onClose,
}: {
  profile: Profile;
  handle: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dataUrl = useQrCode(handle);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      // Dim to focus: a modal task pushes everything else back.
      className="materialize m-auto w-[calc(100%-2.5rem)] max-w-sm rounded-[20px] bg-transparent p-0 backdrop:bg-mono-950/50 backdrop:backdrop-blur-sm"
      // A click landing on the element itself rather than on the card is a
      // click on the backdrop, which is a click outside.
      onClick={(e) => e.target === e.currentTarget && ref.current?.close()}
    >
      <div className="material flex flex-col items-center gap-4 rounded-[20px] p-5 shadow-xl shadow-mono-950/20 ring-1 ring-mono-900/5 dark:ring-mono-50/10">
        {dataUrl ? (
          <CodeWithFace
            profile={profile}
            dataUrl={dataUrl}
            shown={handleShown(profile)}
            className="w-full rounded-2xl bg-white p-4"
          />
        ) : (
          <p className="p-8 text-sm text-mono-500">
            The code could not be drawn.
          </p>
        )}
        <IdentityLines
          profile={profile}
          shown={handleShown(profile)}
          className="w-full text-center"
        />
        <button
          type="button"
          onClick={() => ref.current?.close()}
          className="pressable min-h-11 w-full rounded-2xl bg-mono-900 text-sm font-medium text-mono-50 outline-none ring-mono-400 focus-visible:ring-2 dark:bg-mono-50 dark:text-mono-900"
        >
          Done
        </button>
      </div>
    </dialog>
  );
}

/**
 * One QR, drawn once per value. Null until it lands, or if it never does.
 *
 * Level H because the codes on this screen wear a face — see `CodeWithFace`.
 * It costs modules, not legibility: a handle is short enough that the symbol
 * stays coarse even at the highest redundancy.
 */
function useQrCode(message: string): string | null {
  const [dataUrl, setDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    QRCode.toDataURL(message, {
      width: 512,
      margin: 1,
      errorCorrectionLevel: "H",
    }).then(
      (url) => {
        if (live) setDataUrl(url);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [message]);

  return dataUrl;
}
