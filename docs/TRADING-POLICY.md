# TRADING-POLICY.md — the four-area rails trading architecture

**Mandate (CEO, 2026-12-21):** "update the architecture across four areas:
direction aware smart swap routing, add UX guardrails … liquidity pools for
pesa/xlm, pusd/pesa, pusd/usdc, pesa/usdc, usdt/pesa so that swaps and buys
and sells always have a continuous formula priced depth on both sides …
market making bots to maintain resting bid/ask quotes, keeping a shared
stellar DEX book healthy and avoid dust offer."

**The one rule that binds all four areas:** the public Stellar DEX (books +
protocol pools) is the source of truth; no desk, no OTC, and no figure is
shown to a user unless the guard layer has priced its worst case.

---

## Area 1 — Direction-aware smart swap routing

**Module:** `js/mesh/routing.js` · executed by `swapSmart()` in
`js/mesh/executor.js` · spec: `electRoute()` in `ops/cpp/book-policy.cpp`.

The old lane asked Horizon's path finder for one direction and trusted the
headline rate. The routing engine now:

1. **Detects the direction.** Sending a fixed amount in → **strict-send**
   quotes (protected by `destMin`). Needing a fixed amount out →
   **strict-receive** quotes (protected by `sendMax`).
2. **Quotes the five rails pools** on the constant-product curve and enters
   them as competing candidates — a pool is one hop for any pair it spans
   (the Stellar path is the pool-share asset).
3. **Elects by REALIZED destination value**, not by headline rate. A real
   book trade wins ties against the pool (real-trade doctrine). A quote
   whose realized value is dust-class against the winner is refused, never
   averaged.
4. **Refuses honestly.** No liquidity, crossed book, one-sided book, dust
   trap — the user gets full sentences with the numbers, never a bare rate
   that would vaporize their PESA into a 2.5 XLM bid.

```
smartQuote({ from, to, amount, slippagePct: 2, direction: "send"|"receive" })
  → { op: "strict_send"|"strict_receive"|"pool", destAmount, worstCaseDest,
      path, poolPair?, rate, verdict, warnings[], metrics }
```

## Area 2 — UX guardrails (no dust traps, no deceiving figures)

**Module:** `js/mesh/guardrails.js` · spec: `auditPair()` / `walkFill()` /
`assess()` in `ops/cpp/book-policy.cpp`.

Every trade is assessed BEFORE signing:

| Check | Policy | Verdict |
|---|---|---|
| Dust price levels | price < 0.01 counter-per-base | level dropped, never shown |
| Artifact prices | price ≥ 2.1e9 (INT32_MAX class) | dropped |
| Sub-notional levels | level value < 0.1 counter units | dropped |
| Band sanity | price outside [0.5×, 2×] reference | dropped |
| One-sided book | a side < 0.1 counter units | **refuse** that direction |
| Thin side | side value < 5 counter units | **THIN** — impact warnings mandatory, market orders into the thin side refused by the fill walk |
| Crossed book | best bid ≥ best ask | **refuse** everything |
| Wide spread | spread > 10% | **refuse** (DUST_TRAP) |
| Price impact | realized vs top > 15% | **warn hard** with exact numbers |
| Dust notional | whole trade < 0.1 counter units | **refuse** — "dust trades deceive more than they pay" |
| Partial fill | book cannot absorb the size | **refuse** with the exact fillable amount |

The fill walk (`walkFill`) reports the REAL numbers: average price, price
impact, fill completeness, worst-case protected output (the −2% floor).
`honestRate()` refuses to surface a rate computed from dust — a widget that
cannot show an honest number shows nothing.

## Area 3 — The five rails liquidity pools

**Module:** `js/mesh/pools.js` · ops: `liquidityPoolDeposit` (22),
`liquidityPoolWithdraw` (23), pool-share changeTrust — all wired through
`js/mesh/tx.js` (verified byte-for-byte against an independent XDR encoder
in `ts/tests/tx-parity.test.mjs`).

Stellar PROTOCOL pools (constant product, share trustlines) — not a desk,
not an IOU. The formula prices both sides continuously at any size, and
Horizon path payments cross them automatically the moment they exist:

| Pool (canonical order) | Depth role |
|---|---|
| `XLM/PESA` | the growth asset's home market — base reserve pricing |
| `PESA/PUSD` | PESA ⇄ the $1 peg rail |
| `USDC/PUSD` | peg ⇄ Circle native USDC parity |
| `PESA/USDC` | direct PESA ⇄ USDC without desk conversion |
| `PESA/USDT0` | direct PESA ⇄ Tether's official Stellar rail |

Key engineering facts:

- **Pool id** = SHA-256 of the `LiquidityPoolConstantProductParams` XDR
  (type 0, assetA, assetB, fee 30 bps) — derived deterministically in
  `poolId()`, so every leg agrees on the id without coordination.
- **Canonical ordering** (native < alphanum4 < alphanum12, then code, then
  issuer) decides A/B — `canonicalOrder()` mirrors Stellar core exactly.
- **Fee** = 30 bps (protocol 20). The curve math (`quotePool`,
  `sharesForDeposit`, `withdrawProRata`) mirrors the C++ kernel to 1e-9.
- **Funding:** `poolDeposit({ pair, amountA, amountB })` builds the full
  preflighted plan — share trustline (+0.5 XLM subentry reserve), deposit
  with a ±25% price band (never seed at a price you did not intend), both
  balances checked against selling liabilities. A one-sided pool seed is
  refused ("a one-sided pool prices one side at dust").
- **Exiting:** `poolWithdraw({ pair, amount })` burns shares pro-rata with
  a slippage-guarded min on BOTH assets.

## Area 4 — Market making: the resting quote planner

**Module:** `ops/cpp/book-policy.cpp` `planQuotes()` (the spec) · the
Render-side makers (`market-maker-bot.ts` first maker, `second-maker.ts`
bid side, G0–G11 guards in the monolith) execute the same policy.

The planner keeps the shared DEX book healthy and **never rests a dust
offer**:

| Guard | Rule |
|---|---|
| Min notional | a planned offer below 1.0 counter units is **withheld** — "no dust offers" |
| Budget cap | one bid/ask commits at most its budget (default 500 counter units) |
| Spread floor (G6) | a bid never prices within 2% of the live best ask — never crosses the market |
| Knife guard (G4) | clean price fell >15% in the window → bids stand down, never catch a falling knife |
| Hysteresis (G10) | quotes drift ≤0.5% → hold, no offer churn |
| Crossed refusal | the planner never emits a bid ≥ its own ask |
| Inventory honesty | sizes come from free float = balance − selling liabilities |
| Anchor coherence (G5) | quotes are placed around the anchor; a book mid outside the band is not quoted into |

The `book-audit.json` v2 verdicts (written every 30 min by `relay.py`) name
every pair's health — HEALTHY / THIN / ONE_SIDED / DUST_TRAP / CROSSED —
using the same thresholds, so anyone can verify the book the makers keep.

---

## The mirror rule (engineering discipline)

`ops/cpp/book-policy.cpp` **is the spec** — pure, deterministic, 71 unit
checks, run twice in CI (`mesh-tools.yml`). Every mirror must agree:

| Leg | Mirror |
|---|---|
| Browser (miniapp, website, games) | `js/mesh/guardrails.js`, `js/mesh/routing.js`, `js/mesh/pools.js` |
| Actions / relay | `scripts/relay.py` `policy_verdict()` |
| Render makers | the G-guard stack (same thresholds) |

If a mirror disagrees with the C++, **the C++ wins and the mirror is a
bug**. The test gates:

```bash
# the spec (C++, 71 checks, run twice)
g++ -O2 -std=c++17 -Wall -Wextra -o book-policy-test \
  ops/cpp/book-policy.cpp ops/cpp/book-policy-tests.cpp ops/cpp/dex-pricing.cpp
./book-policy-test && ./book-policy-test

# the browser mirrors (14 tests)
bun test ts/tests/trading.test.mjs

# the tx wire format (byte-identity for legacy ops + independent encoder for the new ops)
bun ts/tests/tx-parity.test.mjs

# the relay mirror
python3 scripts/relay.py --selftest
```

## What changed on the wire (the historic "buy tx failed" root cause)

`ManageBuyOfferOp` is NOT `ManageSellOfferOp`: the protocol carries
`offerID` **first**, then assetToBuy, assetToSell, amount, price. The old
encoder wrote it in sell-offer order — every in-app resting BUY offer was
malformed on the wire and Horizon rejected the transaction before it ever
reached the book. Fixed in `ts/stellar/tx.ts`, verified against the
independent Python encoder (`scripts/xdr_ref.py`), and gated forever in
`ts/tests/tx-parity.test.mjs`. `pathPaymentStrictSend`'s `destMin` and
`pathPaymentStrictReceive`'s `destAmount` are guarded by the same tests
(omitting either shifts every later byte and corrupts the operation).
