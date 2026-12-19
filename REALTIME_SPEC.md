# Rectangle Real-Time Architecture — research, gaps, and the shipped design

Status: shipped as **RLC v1 (Rectangle Live Core)** — `js/mesh/live.js`, the
invariant engine `scripts/invariant.py` + `data/invariants.json`, and the
`invariant` Actions node. This document is the research record the CEO asked
for: what existed, where the gaps were, and what now closes them.

---

## 1. What existed before (the honest inventory)

| Plane | What ran | Measured behavior |
| --- | --- | --- |
| Static CDN | GitHub Pages at rectangle.co.ke (mesh repo) | excellent; free, global, cache-correct |
| Prices | `relay.yml` → CoinGecko/Binance/CoinCap + open.er-api.com | cron `*/30` actually fired ~every 5–6 h (GitHub throttles public-repo schedules). prices.json carried BTC $46k — stale by days. **"After 30/90 min" information — unusable for finance.** |
| Market data | client-side REST polls of Horizon (15 s interval) | real chain data but with polling lag + rate-limit risk under traffic |
| Activity feed | `data/activities.json` batch | same staleness as prices |
| Reconciliation | none automated in the mesh | badges were painted, not gated; a stale attestation rendered silently |
| Bridge | CCTP intents tracked in `cctp-intents.json` | no stuck-intent detection, no circuit state surfaced |
| Rails (mint/burn/bank) | Actions workers + Render desk | append-only journals on the private monolith; idempotent by memo/nonce |

## 2. The gaps (why the old shape could not survive scale)

1. **One write path for all freshness.** Everything waited on a single git
   commit from a throttled cron. No finance product can run on a 5–6 h
   information loop.
2. **Polling under load degrades linearly.** Every widget polling Horizon on
   its own timer multiplies requests by traffic; rate limits then silently
   degrade the UI (worse: it degraded to *wrong* cached numbers with no label).
3. **No honesty protocol.** Nothing told the user how old a number was, which
   plane produced it, or when a feed had degraded. "● live" was decoration.
4. **No drift gates.** Backing/coverage figures rendered green regardless of
   reconciliation state; the disclosed gap (99.66% all-sources) was invisible.
5. **Hard boundaries unguarded.** A CCTP intent stuck between burn and mint
   had no alarm; dedupe relied on ad-hoc checks.

## 3. What is shipped now — the four CEO rules, implemented

### Rule 1 — separate planes
- **Static CDN** — unchanged: docs, marketing, shell pages.
- **Streaming read layer (NEW)** — `js/mesh/live.js` (RLC). Horizon **SSE
  streams**: PESA⇄XLM executed trades, USDC⇄XLM executed trades (the on-chain
  XLM/USD price basis — USDC ≈ $1, so XLM/USD = 1 / (XLM per USDC), median of
  real prints), the PESA order book, and the user's own payment stream
  (`cursor=now`). Events are delivered the moment a ledger closes (~2–5 s);
  parsing and medians run in-memory (the short-TTL cache plane). No server of
  ours is in the loop — the read plane cannot go down because it has no
  deployable component to go down.
- **Append-only ledger** — `data/geek/paid.jsonl`, `data/activities.jsonl`,
  ops journals on the private monolith. Git is the database.
- **Worker queue** — Actions nodes (`relay`, `geek`, `invariant`, `bot-relay`,
  `treasury-ops`), each idempotent, each with SHA-guarded commit retries.

### Rule 2 — freshness labeled per widget
Every consumer renders the live chip: `● live · stream · 2s` (green, streamed),
`◐ polling · stream down · honest fetch` (amber, REST plane), `○ cached feed`
(muted, OFFLINE). The market strip, balances and history all label their
source. A widget **cannot** claim "live" unless its stream is actually live.

### Rule 3 — automated invariant gates
`invariant.yml` runs `scripts/invariant.py` every 30 min on public sources:
- on-chain coverage ≥ 100% (gate), all-sources coverage ≥ 99% (disclosed-gap
  floor), attestation age ≤ 36 h, custodial inventory vs. backing drift,
  CCTP stuck intents = 0.
- Verdict committed to `data/invariants.json` → the app renders an explicit
  **RECONCILED** badge only while gates pass, or a **DEGRADED — read-only
  numbers** banner when they do not. Stale numbers are never served silently.
- Fails closed: unreachable sources ⇒ DEGRADED, never a fake OK.

### Rule 4 — hardened bridge & bank boundaries
- Idempotent event dedupe by record id on every stream (replays cannot
  double-count a trade or a credit).
- Per-stream circuit breaker: 3 consecutive stream failures trip to the REST
  plane; a self-healing re-try follows after 60 s.
- CCTP intents stuck > 6 h flip the invariant verdict and open the bridge
  circuit in the UI (no new "credited" claims are believed while open).
- Claim payments (geek) and desk releases remain memo/nonce-idempotent at the
  ledger layer; a replayed claim hits the `duplicate` guard in the engine.

## 4. Why not C++/Rust *today*, and the upgrade path

The CEO asked for C++/C#/Rust for the hard parts. The Pages plane is static:
no process we own terminates connections there, so a native runtime has
nowhere to run *on that plane*. What was built instead is deliberately
**runtime-swappable**: widgets read `state()` from RLC and never touch
transports directly. When traffic justifies it:

1. **RLC-Edge (Rust, future node)** — terminates the same Horizon SSE on a
   VPS/edge box, fans out via WebSocket to browsers, adds server-side
   aggregation + rate-limit shielding for thousands of concurrent viewers.
   Because the widget contract is `state()`, swapping the transport in
   `live.js` is a one-file change — no page edits, no game edits.
2. **Native core for the rails** — the custody math and XDR signing kernels
   are already pure, dependency-free modules (`tx.js` cross-validated against
   the Stellar XDR spec, byte-for-byte). Porting hot paths to Rust behind the
   same function shapes is a re-implementation, not a redesign.
3. **A scripting DSL** is explicitly deferred: with a stable `state()`
   contract and an append-only ledger, Rectangle's "tough tasks" are solved by
   composition, not by inventing a language. Revisit only if rule-based
   payouts/attestations outgrow JSON configs.

## 5. Traffic posture (surviving high load)

- Reads scale for free: CDN statics + per-browser SSE fan-out from Horizon
  (Horizon is horizontally scaled and cached; our client dedupes, batches and
  backs off — it makes ~2 requests per stream per session, then receives).
- Writes stay idempotent and queued: every mutation is a signed transaction
  the user owns; workers only relay/journal.
- The degraded planes are explicit: if streams die, REST polling resumes at a
  honest-labeled 20 s cadence instead of pretending.

## 6. What to watch next (the metrics that matter)

- Stream uptime (LIVE % of session time) — surfaced in the chip.
- Invariant verdict history — committed per run in git (auditable forever).
- Ledger close → chip update latency (budget: < 5 s p95).
- Horizon rate-limit headroom under traffic (the breaker guards it; monitor
  trip frequency in console telemetry once exposed).
