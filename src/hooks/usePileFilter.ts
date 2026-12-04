import { useMemo, useState } from 'react'

import type { PileItem } from '../components/ui/PassPile'
import { knownBranding } from '../lib/branding'

/** Past this many stalls the pile gets a find field. */
const FIND_AFTER = 6

function nameFor(item: PileItem): string {
  const known = knownBranding(item.pubkey)
  return known?.organizationName || item.fallbackName || ''
}

/** Word starts, so "ba" finds "Kofi's Bakery" but not "Kebab". */
function matches(item: PileItem, q: string): boolean {
  const words = `${nameFor(item)} ${knownBranding(item.pubkey)?.nip05 ?? ''}`.toLowerCase().split(/[\s@._'-]+/)
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => words.some((w) => w.startsWith(part)))
}

/** The pile's find state, held by the caller so it can hide the field while a card is open. */
export function usePileFilter(items: PileItem[]) {
  const [query, setQuery] = useState('')
  const ordered = useMemo(() => {
    const soon = (i: PileItem) => i.expiring?.kind === 'live' && i.expiring.tone !== 'calm'
    return [...items].sort((a, b) => Number(soon(b)) - Number(soon(a)))
  }, [items])
  const shown = query.trim() ? ordered.filter((i) => matches(i, query)) : ordered
  return { query, setQuery, shown, findable: items.length > FIND_AFTER }
}

