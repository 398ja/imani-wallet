/**
 * A fresh bundle id: 32 lowercase hex.
 *
 * Not a stylistic choice: dm-poll's `Bundle-Id: /([0-9a-f]{32})/` is what turns
 * several arriving coupons into one receipt, and a bundle id of any other shape
 * simply does not match, leaving the recipient with N unexplained vouchers.
 *
 * Shared by the two senders of multi-coupon payments: the customer send saga
 * (pay.ts) and the merchant Sell flow (issue.ts).
 */
export function newBundleId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}
