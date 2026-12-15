# PesaRail TON Bridge — finalized specification (v1.0, 2026-12-15)

**Status:** architecture finalized on this date. Observer code is production-grade
in the private engine repo; the mesh-side monitor and status channel are live
here. Custody provisioning (the deposit address and its jetton wallet) is the
remaining operational step and requires the custody ceremony — no bridge moves
value until it exists.

## 1. What the bridge is

The TON leg connects Telegram's chain to the PesaRail corridor in two directions:

| Direction | Path | Status |
|---|---|---|
| TON → PESA (buy path) | user sends **native TON** (with memo) to the custody deposit address → watcher confirms → gw-core authorizes → PESA delivered on Stellar | code finalized; awaiting custody provisioning + host |
| USDT-TON rail | user sends the accepted **USDT jetton** (TEP-74) → same pipeline → pUSD/PESA out on Stellar | code finalized; custody jetton wallet provisioning next |
| Payout (PesaRail → TON) | gw-core emits unsigned intents → host executes a **TEP-74 jetton transfer** built byte-identically by Go and C++ (golden vectors) | builder finalized in Go (`payout.go`) and C++ (`ton-bridge-watch`) |

## 2. The modules (private repo `fe99lo/PesaRail`)

```
gateway/go/ton-watcher      observer: toncenter v2 client, depth-2 finality,
                            dedup by hash, memo discipline, HMAC emissions
gateway/crates/gw-core      decision oracle: idempotency, invariants, rate bounds,
                            hash-chained audit ledger (C SHA-256 kernel)
gateway/tolk/pesa-jetton    TON jetton contracts (TEP-74/TEP-89), compile-gated
gateway/go/ton-watcher/host production host adapter (this finalization)
ops/cpp/ton-bridge-watch    C++ mirror of the watcher for the mesh leg + monitor
                            (this repo: builds data/ton-bridge.json)
```

## 3. Trust posture (unchanged, enforced)

- **The watcher observes and emits. It never decides value movement and never
  holds custody keys.** Its only privilege is the HMAC emission key shared
  with gw-core.
- Every event is `HMAC-SHA256(canonical JSON body)` posted to `gw-core`
  `/gateway/event` with header `x-pesa-sig` (hex). The canonical JSON field
  order is fixed: `kind, chain, asset, tx_hash, from, amount, seqno, at`.
- Invariants: **I5** — a transaction is processed at most once (dedup by hash);
  **I9** — memo/asset discipline: only native TON or the configured jetton
  master with a positive amount is a deposit; nothing else is receivable.
- Finality: a basechain transaction is confirmed when
  `latest_masterchain_seqno - tx_seqno >= 2` (ConfirmationPolicy depth guard).
- Refusals are ledger events, not silent drops. A watcher outage degrades to
  "no new buys" — it cannot corrupt state because it holds no authority.

## 4. The mesh-side monitor (`ops/cpp/ton-bridge-watch`)

A compiled C++17 tool (OpenSSL + libcurl) that mirrors the watcher's policy
for the public leg:

- polls `getMasterchainInfo` (latest seqno) and, when a custody address is
  configured, `getTransactions` on toncenter v2;
- applies the same depth-2 confirmation and I5/I9 rules;
- can emit **HMAC-signed gw-core events** byte-compatible with the Go Emitter
  (`--emit CORE_URL --key hex`) and verifies its own parity with `--selftest`;
- writes the public status snapshot `data/ton-bridge.json` in this repo
  (chain head, custody status, policy, last check) — no addresses or secrets,
  ever.

The monitor is part of the golden-vector discipline: `--selftest` asserts the
HMAC event envelope against fixed vectors, and the TEP-74 body builder in C++
matches `gateway/go/ton-watcher/payout.go` byte-for-byte (`tests-golden/`).

## 5. Status channel

`data/ton-bridge.json` (schema `mesh.tonbridge/v1`) is committed by the relay
and readable by any developer:

```json
{ "schema": "mesh.tonbridge/v1", "chainHeadSeqno": 111980199, "custodyProvisioned": false,
  "policy": { "requiredDepth": 2, "dedup": "by-hash", "memoDiscipline": "I9" },
  "endpoints": { "tonApi": "https://toncenter.com/api/v2" } }
```

## 6. What remains to go live (operational, not architectural)

1. **Custody ceremony**: generate/assign the TON deposit address (and its
   USDT jetton wallet) inside the audited custody paths; record in the custody
   journal — never in this repo.
2. **Host the watcher**: run `gateway/go/ton-watcher/host` (any small VM, or the
   Render leg when re-enabled) with `TON_API_BASE`, `DEPOSIT_ADDR`,
   `ACCEPTED_JETTON`, `PESA_CORE_URL`, `PESA_EMISSION_KEY` in its env.
3. **Compile gate**: Tolk contracts compile only with the audit flag set
   (`compile-gate.sh` refuses mainnet artifacts until the audit is complete).
4. **Point the Telegram bot** at the bridge commands (`/buy` memo discipline).

Until those four steps complete, this file and `ton-bridge.json` honestly
report "custodyProvisioned": false. Nothing here pretends otherwise.
