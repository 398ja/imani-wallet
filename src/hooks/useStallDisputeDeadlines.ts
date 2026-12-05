import { useEffect, useState } from 'react'

import { stallCardPaymentStates, type CardPaymentState } from '../lib/cardPaymentState'
import { openDisputeDeadlines, type DisputeDeadline } from '../lib/disputeDeadline'

/** The stall's open card disputes, soonest first (payment-adapter#353). Empty while asking or when unknown. */
export function useStallDisputeDeadlines(stallPubkey: string | undefined): DisputeDeadline[] {
  const [states, setStates] = useState<{ stall?: string; value?: CardPaymentState[] }>()
  const [now] = useState(() => Date.now())
  useEffect(() => {
    let live = true
    void stallCardPaymentStates(stallPubkey).then((value) => {
      if (live) setStates({ stall: stallPubkey, value })
    })
    return () => {
      live = false
    }
  }, [stallPubkey])
  return states?.stall === stallPubkey ? openDisputeDeadlines(states?.value, now) : []
}
