# PesaRail Mesh — public face, data relay and node spec of Rectangle

**This repository serves the PesaRail public site: https://rectangle.co.ke/**

PesaRail is the multi-bank deposit rail and pUSD stablecoin engine built by
[Rectangle](https://www.rectangle.co.ke). The production engine lives in the
private monorepo (`fe99lo/PesaRail`); this public repository carries its
**public face, the open data channel and the mesh node specification** —
no dedicated servers anywhere:

- **Public frontend** — `index.html` (public face) and `miniapp/` (Telegram-ready
  pUSD wallet page), plain static HTML served by GitHub Pages.
- **Serverless data relay** — a scheduled GitHub Actions job (`relay.yml`, every
  30 minutes) refreshes `data/prices.json` and `data/activities.json` from public
  sources only, and commits the snapshots back to this repo.
- **Attestation channel** — `data/attestation.json` holds the latest reserve
  attestation; the PesaRail engine pushes updates whenever a new attestation is
  recorded (`mesh-relay/push_attestation.mjs` in the private monorepo → GitHub
  Contents API).
- **Mesh node specification** — [`MESH_NODE_SPEC.md`](MESH_NODE_SPEC.md): how every
  piece of user hardware becomes a unique, open node, with Stellar as the shared
  realtime database (consensus without mining) and self-custody wallets.

## Pages source

GitHub Pages is enabled from the `main` branch, root path. The site is fully
static — HTML, CSS and JSON. No build step.

## Live data, never hardcoded

The frontend renders **nothing fabricated**: prices are fetched live in the browser
(CoinGecko → Binance → relay snapshot), pUSD supply is fetched live from Stellar
Horizon, and attestation figures load from the engine-pushed snapshot. If a source
is down the page shows the gap instead of a stale or invented number. The relay
script follows the same rule — no seed data, no fallback constants.

## Data endpoints (for developers)

All under `https://rectangle.co.ke/data/`:

| File | Schema | Contents | Refreshed |
|---|---|---|---|
| `prices.json` | `mesh.prices/v1` | XLM, BTC, USDC, USDT, pUSD in USD and KES + USD/KES rate | every 30 min by relay |
| `activities.json` | `mesh.activities/v1` | recent on-chain payments of the pUSD issuer (mints, redemptions, releases) + custodial inventory from Horizon | every 30 min by relay |
| `attestation.json` | `mesh.attestation/v1` | latest reserve attestation metrics (hash-chained) | on each attestation, pushed by the engine |
| `partners.json` | `mesh.partners/v1` | rail & partner board — banks, M-Pesa, desk, channels | ops, via signed commits |
| `ops.json` | `mesh.ops/v1` | hybrid leg state: primary leg, Render leg (suspended/active), bot + keepalive wiring | CEO desk / CeoDesk CLI, signed commits |
| `ceo-journal.json` | `mesh.ceo-journal/v1` | hash-chained CEO decision journal (SHA256(seq\|ts\|note\|prev)) | every CEO action, signed commits |
| `health.json` | `mesh.health/v1` | keepalive probe results for the mesh URLs (+ Render when active) | every 30 min by keepalive |
| `ton-bridge.json` | `mesh.tonbridge/v1` | TON bridge status: chain head, custody state, I5/I9 policy | relay + `ops/cpp/ton-bridge-watch` |

Price sources: CoinGecko → Binance → CoinCap (fallback chain), USD/KES from
open.er-api.com. On-chain data: Stellar **public network** Horizon.

## SEP-1 anchor file (stellar.toml)

Published from this repo at `.well-known/stellar.toml` and — because Horizon
fetches the anchor from the bare FQDN and home_domain cannot contain a path —
also at **`https://fe99lo.github.io/.well-known/stellar.toml`** (served by the
user-site repository). The issuer's `home_domain` is re-pointed there with one
signing operation via `ops/cpp/stellar-set-domain` in the private monorepo
(compile + testnet-proven 2026-12-15; the CEO runs it locally with
`ISSUER_SECRET` from env — never committed). Once signed, wallets, exchanges
and explorers validate PUSD/PESA directly from this file.

## TON bridge

The Telegram/TON leg is finalized: see [`TON_BRIDGE.md`](TON_BRIDGE.md) —
architecture, invariants (I5 dedup, I9 memo discipline, depth-2 finality,
HMAC-signed observer events), the compiled C++ monitor
(`ops/cpp/ton-bridge-watch` in the private repo) and the honest go-live
checklist. Status: `data/ton-bridge.json` (custody provisioning pending —
the bridge reports `custodyProvisioned: false` until the ceremony runs).

## Keepalive (hybrid legs)

`keepalive.yml` (this repo, public → free Actions minutes) probes the mesh
leg every 30 minutes — face, **miniapp**, telegram-app shim, data feeds —
and commits `data/health.json`; it pings the Render leg **only when**
`ops.json` has `renderLeg: "active"`, so resuming Render auto-resumes its
pings. Honest limits (measured 2026-11): GitHub throttles frequent crons;
`*/30` on a public repo is the sweet spot; UptimeRobot remains the external
monitor of choice for a hard SLA on the Render leg.

## Telegram miniapp

`miniapp/` is the pUSD wallet page, Telegram WebApp-ready (theme-aware, start-param
balance lookup, live prices and attestation). The bot's `/app` button URL is built as
`{PESARAIL_API_URL}/telegram-app`, so when the Rust bot is rehomed set
`PESARAIL_API_URL=https://rectangle.co.ke` — the `telegram-app/`
directory redirects into the miniapp. The menu button + commands are set with
`pesarail-bot/set-menu-button.mjs` (private repo; `TG_BOT_TOKEN` from the
secret store). The bot backend itself has no serverless host while Render is
closed; the miniapp works standalone regardless.

## On-chain facts (all public)

- **pUSD asset** on Stellar public network, issuer
  `GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC`
  (public key from the PesaRail `.env.example` — safe to publish, it is an on-chain address).
- **PESA utility asset**, issuer
  `GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M` (locked, `AUTH_IMMUTABLE`).
- Custodial treasury account
  `GDGMXKVUWJ5Y57CVPT72S7NUN4ASOS72YGTFZDV5DNNVCOBVJCXITTYI`.
- Latest attestation **seq 3, period 2026-12**, `chainVerified: true` (v2: basis matrix,
  itemized reconciliation, risk reserve, bank-confirmation pipeline):
  proven fiat backing **$7,865,470.52**, on-chain circulation **7,694,549.77 pUSD**
  (coverage 102.5% on-chain; 99.66% against the full recorded ledger — the ~$26.7k
  reconciliation gap is disclosed, not hidden).
- **The fiat figure is itemized**: `data/reserve-events.json` publishes the
  transaction record behind it — 21 proven events, each pairing a bank debit
  reference (integrity hash re-derived on every read) with the mint it produced
  on the public Stellar ledger; the events sum to the figure exactly, and the
  record itself sits inside the quantum seal.

## Custom domain — rectangle.co.ke (configured, DNS pending)

The Pages site is bound to the apex domain **rectangle.co.ke**:

- `CNAME` file committed in this repo (content: `rectangle.co.ke`), Pages custom
  domain set via the API; the keepalive workflow probes `https://rectangle.co.ke/`
  every cycle and records the code in `data/health.json` (`000` until DNS lands,
  `200` once it does — no human check needed).
- **DNS records to add at the registrar (one time, CEO action):**
  - apex A records: `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`
  - `www` CNAME → `fe99lo.github.io.`
  - enforce HTTPS once the first build on the domain succeeds (enforce checkbox / API).
- SEP-1 anchor file becomes domain-anchored: `https://rectangle.co.ke/.well-known/stellar.toml`
  (the github.io mirror serves the same file meanwhile). The issuer's
  `home_domain` re-point to `rectangle.co.ke` is one signing operation from the
  CEO desk signer (or the offline `stellar-set-domain` binary from the
  `mesh-tools` workflow artifacts — see `ops/cpp/`).

## Telegram relay node — the bot lives on the mesh

The bot no longer needs a host process. `ops/cpp/mesh-relay.cpp` (C++17 + libcurl,
zero third-party deps — same discipline as the other ops tools) is one poll cycle
per invocation, run on an Actions schedule (`mesh-relay.yml`, */5). Every scheduled
run is a mesh node that:

- long-polls Telegram `getUpdates` (offset cached in the Actions cache — zero git noise),
- answers `/start /app /prices /stats /attestation /link /balance /bridge` from
  **public sources only** (this repo's `data/*.json` + Stellar Horizon) — never
  hardcoded prices; a failed upstream answers "source failed", not fiction,
- validates `/link` addresses with a full strkey CRC16-XModem check and commits
  `data/bot-registry.json` **only when someone actually links** (git as the
  distributed database, every change a public auditable commit),
- attaches an inline miniapp button (Telegram `web_app`) on every welcome/app reply.

One-time wiring (from the CEO desk → Bot & channels): paste `TG_BOT_TOKEN` → the
desk re-points the menu button + commands to the **current** site (this kills the
retired-Render URLs Telegram still stores from the Render era), clears any old
webhook so polling owns the updates, stores the token as a sealed-box repo secret
and dispatches the relay. The full Rust bot (`pesarail-bot/`) remains the
Render-leg engine — hybrid, not replaced.

## C++ node tools (imported from the engine repo)

`ops/cpp/` carries the mesh-leg native tools (speed/efficiency seam):

| Tool | Role |
|---|---|
| `mesh-relay.cpp` | Telegram relay node (this repo, mesh-native) |
| `ton-bridge-watch.cpp` | TON observer — refreshes `data/ton-bridge.json` on every relay cycle; HMAC envelope byte-compatible with the Go watcher |
| `stellar-set-domain.cpp` | the issuer `home_domain` signer (SET_OPTIONS, ed25519 via OpenSSL, zero deps) — offline CEO signing op |

`mesh-tools.yml` builds all three and publishes the binaries as workflow
artifacts so the CEO can download the signer and run it on a private machine;
the relay workflow compiles + caches them for the scheduled cycles.

## Telegram miniapp

`miniapp/` is the pUSD wallet page, Telegram WebApp-ready (theme-aware, start-param
balance lookup, live prices and attestation). The bot's `/app` button and the
menu button now point at the CURRENT site (mesh origin or rectangle.co.ke after
domain cutover — whichever the desk wiring used last); `telegram-app/` still
redirects into the miniapp for the `{PESARAIL_API_URL}/telegram-app` path shape.
The miniapp works standalone regardless of the bot.

## Operations console (unlisted)

A **login-gated CEO desk** is served at an unlisted URL shared with the
Rectangle team (not published in this public repository, and not linked from
any public page — the successor of the Render access page). It exposes:
attestation detail, on-chain inventory, activity, relay health, channel status,
partner-board management, attestation push, the **hybrid leg control**
(resume/suspend the Render leg with one click — `render.yaml` and the Render
service stay untouched) and the hash-chained CEO journal. **v2 adds the CEO
signer:** issuer operations signed in the browser tab (ISSUER_SECRET typed,
used, wiped — never stored, never sent to anything but Horizon inside a signed
envelope): `home_domain` re-point, fresh partner/bank/lender account
creation + funding, pUSD payment to provisioned partners — plus Bot & channels
wiring (menu button/commands/webhook/secret/dispatch), the APP_ORIGIN switch
(mesh origin ↔ rectangle.co.ke) and the TON bridge custody desk. Writes go
through the GitHub API with an ops-scoped token held only in the operator's
browser; repo secrets are sealed-box encrypted in-tab (tweetnacl + inline
RFC-7693 blake2b, verified against hashlib). The passcode gate is a visibility
lock (documented on the page itself). The private monorepo additionally ships
`ops/dotnet/Rectangle.CeoDesk` — the same desk as a C# CLI for scripted/SSH sessions.

## Roadmap

1. **Phase 1 (live)** — public site + serverless relay + miniapp on GitHub Pages;
   custom domain `rectangle.co.ke` configured (DNS records = the one remaining step);
   Telegram relay node answering on the mesh.
2. **Phase 2** — mesh nodes: browser-resourced P2P layer, per-node activity
   attribution (Bitcoin-style), browser storage persistence, peer exchange
   ([spec](MESH_NODE_SPEC.md) §5).
3. **Developer platform** — the `data/*.json` channel is the open interface today;
   the mesh SDK and signed control surfaces follow the node spec.

## Secrets

None committed. This repository contains public keys and public data only.
Runtime secrets live in repo secrets (sealed-box): `TG_BOT_TOKEN` (set from the
desk). The CEO's `ISSUER_SECRET` is NEVER stored anywhere — it lives in the
operator's browser tab for the duration of one signing operation, or on the
CEO's machine with the offline binary.
