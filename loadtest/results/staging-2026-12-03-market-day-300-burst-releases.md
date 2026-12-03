# Market day, 300-customer 8-minute burst: release builds (2026-12-03)

Recipe: `faucet-stalls.mjs --count 40 --fresh`, then
`DAY_DURATION=8m CUSTOMER_PEAK=300 STALL_COUNT=40 k6 run loadtest/market-day.js`, with spread
arrivals (`ARRIVAL_SPREAD_SECONDS` default).

Builds: cashu-mint 0.51.0, gateway-customer 0.56.0 (imani-bom 0.2.37: imani-wallet-lib 0.10.5,
cashu-lib 0.31.3), payment-adapter 0.17.4 inside the mint.

| Run | Gateway | Mint wait p50 | Mint wait p95 | Server `POST /v1/mint` p95 | Delivered |
|---|---|---|---|---|---|
| Before any fix | old | | 7.7 s | 2.7 s | |
| Pre-release (aae) builds, spread | aae | 2.5 s | 5.6 s | 0.73 s | 177 |
| Release run 1 | 0.56.0 | 2.5 s | 8.8 s | 2.2 s | 174 |
| Release run 2 | 0.56.0 | 2.5 s | 7.0 s | 0.58 s | 177 |
| A/B: aae gateway on mint 0.51.0 | aae | 2.6 s | 6.7 s | | 155 |

Reading:

- The median sale (about 2.5 s) is unchanged and is mostly staging's payment settle delay.
- The p95 moves by about 2 s between back-to-back runs of the same builds. The aae gateway on
  the same mint gave 6.7 s against 7.0 s for 0.56.0, so the release builds do not regress.
- Server-side mint p95 stays under 1 s except in run 1, where the `expiry` phase (two
  payment-adapter calls before the quote lock) reached 0.55 s at p95.
- Delivered counts (155 to 177 of 300) are capped by the per-IP issuance limit, a test artefact.

Next lever: `MintTask` asks the payment adapter for TTL and createdAt on every mint, before the
lock, even when the mint's own row already shows the quote paid. An expiry never blocks a paid
quote, so a paid row could skip both calls.
