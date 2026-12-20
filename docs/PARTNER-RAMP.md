# PARTNER-RAMP.md — the PesaRail Partner Ramp Protocol (PRP v1)

**Mandate (CEO, 2026-12-21):** "ensuring ledger books are accurate … come up
with a way, after understanding how crypto acts in Kenya, to address onramp
and offramp that would require companies to plug into our technology and
serve their customers — Rectangle helping and opening a wider market and
capital flow to its users."

**The design in one line:** licensed companies plug in as RAMP PARTNERS —
they own the customer and the regulated fiat leg, PesaRail owns the rails,
the reserves and the onchain leg, and every shilling is traceable through a
double-entry ledger that reconciles against the public chain.

---

## 1. The Kenyan legal frame this protocol is built on

| Instrument | What it establishes | What PRP v1 does about it |
|---|---|---|
| **VASP Act, 2025** (in force 4 Nov 2025) | Licensing + supervision of virtual asset services in or from Kenya; dual regulators: **CBK** (payments/stablecoins) and **CMA** (markets/exchange) | Every ramp partner must hold, or be exempt from, a VASP licence for the activity they plug in. Licence category + number are verified at partner onboarding and stored in the partner registry |
| **VASP Regulations, 2026** (Legal Notice 134 of 2026, gazetted 24 Jul 2026) | Ten licence categories across CBK/CMA; minimum paid-up capital (stablecoin issuer ≈ KES 300M; VA wallet provider ≈ KES 150M); fit-and-proper, reporting and renewal rules | Partner onboarding checks the capital class implied by the services the partner actually performs (see the role table below) — a partner that only routes fiat never claims a category it cannot evidence |
| **POCAMLA (Cap. 59A) as amended by the VASP Act 2025** | Every VASP is a **reporting institution** — KYC, record-keeping, suspicious-transaction and threshold reporting to the **Financial Reporting Centre (FRC)**; the **travel rule** applies to VA transfers | The partner is the reporting institution for its customers. PRP v1 carries the travel-rule data fields (originator/beneficiary name + account + VA amount) on every session, and PesaRail enforces their presence above the de-minimis threshold |
| **CBK stablecoin rules** | pUSD issuance sits in the stablecoin-issuer category — **CBK territory** | Rectangle stays the single issuer of record with public reserve attestation (`data/attestation.json`, gated by `data/invariants.json`). Partners NEVER mint or burn; they redeem against the issuer's reserve through the ramp |
| **Finance Bill 2026 (proposed ss. 6C–6D, Tax Procedures Act)** | VASPs file annual information returns with the tax authority | The ledger keeps per-partner, per-session records sufficient to produce those returns without a data project: every entry carries partner id, direction, fiat rail, amount and timestamp |

> This table is engineering guidance, not legal advice — licence
> determination for a specific partner is confirmed with Kenyan counsel
> before that partner goes live.

## 2. Roles — who owns what

| Role | Owns | Does NOT |
|---|---|---|
| **Rectangle (PesaRail)** | The rails: pUSD issuance + reserve, PESA, the five rails pools, the DEX market, the attestation, the ledger engine, PRP v1 API | Never holds a partner's customer KYC file; never executes a fiat payment on the partner's behalf; never mints against anything but verified reserves |
| **Ramp partner** (bank, PSP, SACCO, remitter, licensed exchange) | The customer relationship, KYC/AML, the fiat leg (M-Pesa Daraja / Jenga / Buni / Coop / SCB / Absa — see `data/partners.json`), FRC reporting for its customers | Never touches the reserves; never quotes off-DEX prices; never settles onchain under its own key |
| **Customer** | One Stellar address (or the partner's custody) | — |

**Why this shape:** the partner already has the licence, the bank
relationships and the customers; Rectangle already has the rails, the
reserves and the market. PRP v1 joins them at ONE seam — the ramp session —
and that seam is fully reconciled. Each side's compliance burden stays
exactly where the law puts it.

## 3. Ledger integrity — the books that cannot lie

Every ramp movement is a **paired, append-only journal entry** with a
deterministic id (idempotency key = partner id + session id + entry type):

```
ONRAMP  session s:  DR reserve:kes-pending   s.fiatAmount
                    CR customer-liability:s   s.fiatAmount
        settle s:   DR customer-liability:s   s.fiatAmount
                    CR pUSD-issued            s.assetAmount   (tx: <hash>)

OFFRAMP session s:  DR pUSD-redemptions       s.assetAmount   (tx: <hash>)
                    CR customer-liability:s   s.assetAmount
        payout s:   DR customer-liability:s   s.assetAmount
                    CR reserve:kes-outgoing   s.fiatAmount    (rail ref: <mpesa/jenga code>)
```

Invariants the engine enforces on every write (mirroring the existing
`invariants.json` gates):

1. **Balance**: sum(DR) = sum(CR) at every moment, per partner and globally.
2. **Three-way reconciliation**: ledger liability ↔ onchain balances
   (Horizon) ↔ reserve attestation. Drift beyond the configured threshold
   flips the ramp leg to DEGRADED (sessions pause; the public verdict
   already shows it) — the numbers are never silently wrong.
3. **One fiat leg ↔ one onchain leg**: a session cannot settle twice; the
   idempotency key makes retries harmless.
4. **Rates are quoted, not remembered**: every entry stores the fx rate,
   its source and its timestamp — a recon can re-derive every figure.
5. **Immutability**: entries are append-only; corrections are reversing
   entries, never edits. The git-committed ledger is the audit trail.

## 4. PRP v1 API contract

Auth: partner API key + HMAC-SHA256 request signing (timestamped, replay
window 60s) — same signing discipline as the existing bank rails.

| Endpoint | Purpose |
|---|---|
| `POST /ramp/v1/partners/onboard` | (admin) register partner: licence category + number, fiat rails, tiers, webhook URL, HMAC secret |
| `POST /ramp/v1/sessions` | open a ramp session `{direction: "onramp"\|"offramp", fiat: {currency, rail, amount}, asset: {code, amount}, customer: {ref, tier}, travelRule: {...}}` |
| `GET  /ramp/v1/sessions/{id}` | status machine: `created → quoted → funds_pending → fiat_received → settled{txHash} → paid` (offramp) or `created → quoted → funds_pending → settled{txHash}` (onramp); every failure is `failed{code, human}` |
| `POST /ramp/v1/sessions/{id}/confirm-fiat` | partner confirms the fiat leg landed (bank/M-Pesa reference) |
| `POST /ramp/v1/sessions/{id}/execute` | executes the onchain leg — onramp: deliver pUSD from the issuer lane at the quoted rate; offramp: receive pUSD, route the fiat payout through the partner's rail |
| `POST /ramp/v1/webhook/{partner}` | signed callbacks to the partner on every state change |

Pricing rule: every quote is the **public DEX quote** for the asset leg
(the same `smartQuote` policy as the user lanes) plus the published fiat
fx rate — partners cannot buy a private desk price, and users are never
worse off than the partner channel.

KYC tiers (partner owns the file; PesaRail enforces the tier limit):

| Tier | Evidence | Daily limit (configurable, not hardcoded) |
|---|---|---|
| 0 | phone | ≤ KES 1,300 (~$10) |
| 1 | ID + phone | ≤ KES 65,000 (~$500) |
| 2 | ID + bank + address | ≤ KES 650,000 (~$5,000) |
| 3 | enhanced due diligence | partner's licence ceiling |

## 5. Sequence (onramp)

```
Partner                PesaRail                          Public chain
   │ POST /sessions ──────▶│ quote = DEX + fx, ledger: quote entry
   │◀─── quoted ───────────│
   │ customer pays KES ────▶ (M-Pesa/bank rail → reserve account)
   │ POST confirm-fiat ───▶│ ledger: DR reserve-pending / CR liability
   │ POST execute ────────▶│ mint/deliver pUSD at quote ────▶ tx hash
   │◀── webhook settled ───│ ledger: DR liability / CR pUSD-issued
```

Offramp mirrors it: pUSD in → burn/redemption against reserve → fiat out
through the partner's rail → `paid` with the rail reference on the entry.

## 6. What Rectangle gains

- **Wider market without wider licensing**: partners bring their customers
  under their licences; Rectangle's issuer position (reserve-backed,
  attested) is unchanged.
- **Capital flow that is real trade**: every settlement crosses the public
  rails — the volume lands on the DEX, the market making and the pools
  (see `docs/TRADING-POLICY.md`) price it, and the books reconcile.
- **Banks can finally plug in**: the API is the same shape banks already
  speak (idempotent sessions, signed webhooks, ISO-20022-friendly refs),
  and the Kenya rail integrations in `data/partners.json` carry the fiat
  legs.

**Engine location:** the executable engine ships in the private monolith
(`src/lib/crypto-rails/partner-ramp.ts`) behind the Render API; this public
spec is what partners integrate against. The two must never disagree —
where they appear to, the protocol doc wins and the engine is the bug.
