# PesaRail Mesh — public face and data relay of Rectangle

**This repository serves the PesaRail public site: https://fe99lo.github.io/pesarail-mesh/**

PesaRail is the multi-bank deposit rail and pUSD stablecoin engine built by
[Rectangle](https://www.rectangle.co.ke). The production engine lives in the
private monorepo (`fe99lo/PesaRail`); **this public repository mirrors its
public face and carries the open data channel** — no dedicated servers anywhere:

- **Public frontend** — `index.html` (public face) and `admin.html` (ops console),
  plain static HTML served by GitHub Pages.
- **Serverless data relay** — a scheduled GitHub Actions job (`relay.yml`, every
  30 minutes) refreshes `data/prices.json` and `data/activities.json` from public
  sources only, and commits the snapshots back to this repo.
- **Attestation channel** — `data/attestation.json` holds the latest reserve
  attestation; the PesaRail engine pushes updates here whenever a new attestation
  is recorded (GitHub Contents API).

## Pages source

GitHub Pages is enabled from the `main` branch, root path. The site is fully
static — HTML, CSS and JSON. No build step.

## Data endpoints (for developers)

All under `https://fe99lo.github.io/pesarail-mesh/data/`:

| File | Schema | Contents | Refreshed |
|---|---|---|---|
| `prices.json` | `mesh.prices/v1` | XLM, BTC, USDC, USDT, pUSD in USD and KES + USD/KES rate | every 30 min by relay |
| `activities.json` | `mesh.activities/v1` | recent on-chain payments of the pUSD issuer (mints, redemptions, releases) + custodial inventory from Horizon | every 30 min by relay |
| `attestation.json` | `mesh.attestation/v1` | latest reserve attestation metrics (hash-chained) | on each attestation, pushed by the engine |

Price sources: CoinGecko → Binance → CoinCap (fallback chain), USD/KES from
open.er-api.com. On-chain data: Stellar **public network** Horizon.

## On-chain facts (all public)

- **pUSD asset** on Stellar public network, issuer
  `GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC`
  (public key from the PesaRail `.env.example` — safe to publish, it is an on-chain address).
- **PESA utility asset**, issuer
  `GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M` (locked, `AUTH_IMMUTABLE`).
- Custodial treasury account
  `GDGMXKVUWJ5Y57CVPT72S7NUN4ASOS72YGTFZDV5DNNVCOBVJCXITTYI`.
- Latest attestation **seq 2, period 2026-12**, `chainVerified: true`:
  proven fiat backing **$7,865,470.52**, on-chain circulation **7,694,549.77 pUSD**
  (coverage 102.5% on-chain; 99.66% against the full recorded ledger — the ~$26.7k
  reconciliation gap is disclosed, not hidden).

## Admin console

`admin.html` is a read-only ops window (attestation detail, inventory, activity
log, relay health). It holds no credentials and performs no mutations — write
operations stay in the PesaRail engine. Phase 2 mesh nodes add live control
surfaces with per-node attribution.

## Roadmap

1. **Phase 1 (live)** — public site + serverless relay on GitHub Pages.
2. **Phase 2** — mesh nodes: browser-resourced P2P layer, per-node activity
   attribution (Bitcoin-style), browser storage persistence, peer exchange.
3. **Custom domain** — point `rectangle.co.ke` (or a subdomain) at this Pages site:
   CNAME file in this repo + DNS records + Pages verification.
4. **Developer platform** — public API returns with the mesh layer; until then the
   `data/*.json` channel is the open interface.

## Secrets

None. This repository contains public keys and public data only.
