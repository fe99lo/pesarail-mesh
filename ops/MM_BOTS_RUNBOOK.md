# MM Bots — the market-making leg (area 4) — operator runbook

**Mandate (CEO, four-area architecture):** direction-aware smart routing (shipped, `js/mesh/routing.js`), UX guardrails (shipped, `js/mesh/guardrails.js`), five rails pools (shipped, `js/mesh/pools.js`), and **market-making bots maintaining resting bid/ask quotes — keep the shared Stellar DEX order book healthy and avoid dust offers** (this engine, `scripts/mm-bots.mjs`).

**Why it matters:** `data/book-audit.json` shows the rails books were ONE_SIDED (no tradeable bid depth anywhere) and two were CROSSED (poison levels). Users selling hit "dust traps"; the guardrails refuse those fills honestly, but refusal alone does not make a market. The bots leg rests the missing side.

---

## What one cycle does (every 5 minutes)

1. **Selftest gate** — 22 assertions on planner math, poison/knife guards, dust veto, bid inversion and the offer diff. The engine refuses to run a cycle if its own math fails.
2. **Reference pricing** — the same clean-trade method as the market-cap truth (dust-filtered median of executed PESA/XLM trades × live XLM/USD; stables at their pegs). Never dust prints, never FDV.
3. **Book audit** per pair — two-sided verdict (HEALTHY / THIN / ONE_SIDED / POISON / CROSSED), poison detection at ±5% around the reference.
4. **Quote plan** per pair — bid and ask levels around the reference at the pair's half-spread, sized from the USD budget cap and clamped to real wallet inventory. **Dust veto is absolute:** a resting offer below 1.0 counter-unit notional is never planned (mirrors `book-policy.h MIN_MM_NOTIONAL`).
5. **Knife guard** — a book crossed with *sane* levels is refused ("never quote into it"). A book crossed or poisoned by an *out-of-band* level gets healed: the bot rests sane quotes around the reference and lets takers consume the poison level.
6. **Kill switches** — reference moved >15% since last cycle → that pair's quotes are pulled; ≥3 consecutive Horizon failures → execution frozen; live execution additionally requires `vars.MM_LIVE=true` **and** `secrets.MM_BOT_SEED`.
7. **Execution (live only)** — the planned quotes are diffed against the maker's resting offers: cancels first (free reserves), then updates (price drift >0.4% or size drift >10%), then creates — max 12 ops per transaction, everything re-runnable next cycle.
8. **Publish** — the whole plan, audits, inventory, actions and notes are committed to `data/mm-state.json`: the market-making leg is publicly auditable like every other leg.

## Modes

| Mode | When | What runs |
| --- | --- | --- |
| `observe` | default (no `MM_LIVE` var or no seed) | steps 1–6 + public state. **Nothing is placed.** |
| `live` | `vars.MM_LIVE=true` **and** `secrets.MM_BOT_SEED` | all steps including offer management |

## Going live — the exact sequence

1. Generate a dedicated maker wallet (never a user wallet, never the issuer): create it on the wallet page, save the S… seed offline.
2. Fund it once: ≥3.5 XLM (base reserve + offer/trustline pads) **plus** the first working inventory of the rails assets (PESA on the ask side, pUSD/USDC on the bid side). Trustlines for PESA/PUSD/USDC/USDT are added by the engine when `vars.MM_AUTO_TRUST=true` (default).
3. Seal the seed: repo **Settings → Secrets and variables → Actions → New repository secret**, name `MM_BOT_SEED`, value = the S… seed.
4. Add the repo **variable** `MM_LIVE` = `true`. The next cycle (≤5 min) executes.
5. Watch the first cycles: `data/mm-state.json` shows per-pair `executed` entries with tx hashes; the books in `data/book-audit.json` should flip to TWO_SIDED within minutes.

## The pUSD→XLM bootstrap (activation via the stablecoin rail)

Per CEO directive, bot wallets are activated and topped up **via pUSD — never fresh XLM from outside**: when the maker's XLM falls below the waterline (3.5) and it holds ≥ `MM_BOOTSTRAP_MIN_PUSD` (default 100) pUSD, the engine's bootstrap leg converts up to `MM_BOOTSTRAP_MAX_PUSD` (default 500) pUSD → XLM per cycle at the peg reference with a 1.5% protection floor. Governed by `vars.MM_BOOTSTRAP` (default on).

## Safety rails (what can never happen)

- **No dust offers** — sub-notional offers are vetoed at planning and swept at execution (reason `dust`).
- **No quoting into sane crossed books** — refused; poison books get healed, not refused.
- **No runaway inventory** — every side is clamped to the maker's real balances minus the XLM waterline.
- **No silent trading** — every cycle publishes its full plan and every action's tx hash.
- **No key exposure** — the seed exists only as a repo secret; it is never logged, committed or echoed.
- **No single point of failure** — observe mode keeps the public audit alive even with every secret removed.

## If something looks wrong

- `data/mm-state.json` `notes[]` names the reason (kill switch, circuit breaker, wallet below waterline, execution error — with Horizon's message).
- Kill everything instantly: set repo variable `MM_LIVE=false` (or delete it). The next cycle stops placing and starts observing; resting offers stay until cancelled by hand or re-enabled.
- Pull quotes for one pair only: the >15% reference deviation kill switch fires automatically; it re-arms next cycle.
- The C++ spec `ops/cpp/book-policy.cpp` is the source of truth: if this engine's mirror ever disagrees with it, the engine is the bug.
