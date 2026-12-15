# PesaRail Mesh — Node Specification

**Version: 0.1 (Phase 2 draft) · Status: open specification · Maintained by Rectangle (creators of pUSD)**

PesaRail Mesh is how the platform escapes rented servers permanently. Every piece of
hardware used to reach the system — a phone in a kiosk, a shop laptop, a partner's
desktop — runs a node. The network is made of the same devices the users already own.
This document specifies what a node is, what it may do, and how it stays honest.

## 1. Design principles

| Principle | Meaning |
|---|---|
| **Distributed, not "serverless"** | There is no central server to rent, suspend or seize. Capability lives on participants' hardware and on public infrastructure (Stellar network, this GitHub repository). |
| **Uniqueness** | Every node has a cryptographic identity generated on that hardware. Activities are attributable to a specific node — in the spirit of Bitcoin's one-hash-one-block discipline, without the waste. |
| **Openness** | This specification, the data channel schemas (`mesh.*/v1`) and the reference node are public. Anyone can run a node; nobody needs Rectangle's permission to read the ledger. |
| **Self-custody** | Wallets belong to users. Key phrases are generated client-side and never leave the device. No node, no operator and no server ever sees a seed phrase. |
| **Any browser is a database** | A node keeps its working state in browser storage (IndexedDB / localStorage), reconstructing canonical truth from the chain when needed. Install nothing, own nothing, still participate. |
| **The chain is the database** | The Stellar network is PesaRail's realtime database of record. Browsers mirror; the ledger decides. |

## 2. Stellar as the realtime database

PesaRail's core state — pUSD supply, balances, mint/burn movements, escrow claims —
lives on the **Stellar public network**, the way Bitcoin's state lives in its chain.

The difference is the consensus engine. Bitcoin pays for agreement with proof-of-work:
hardware burning electricity to solve puzzles. Stellar uses the **Stellar Consensus
Protocol (SCP)** — federated Byzantine agreement among known validators:

- finality in ~3–5 seconds,
- **no mining, no puzzle-solving, no energy arms race** — consensus costs a few
  signatures, not a power plant,
- the ledger is public, append-only and independently verifiable by any node,
- Soroban contracts (e.g. the PesaDistributor 2-of-2 claim contract) carry the
  authorization logic on-chain, so "who may move what" is enforced by the network,
  not by our servers.

Practically: a browser node never waits for a backend. It reads Horizon, it submits
signed transactions, and the network settles them. The realtime database of PesaRail
*is* the Stellar ledger plus each node's local mirror of it.

## 3. Node identity (uniqueness)

1. On first run, the node runtime generates an **Ed25519 keypair** locally
   (`crypto.subtle` /libsodium-wrappers — no server round-trip).
2. The **node ID** is the hex-encoded SHA-256 of the public key, truncated to 16
   bytes. It is self-certifying: presenting activity signed by the key proves the ID.
3. Identity is persisted in browser storage (`localStorage: mesh_node_id`,
   `IndexedDB: node_keys`) so one device keeps one identity.
4. Every activity a node contributes (relay verification, activity submission,
   future validation duties) is signed and recorded with that node ID — the
   Bitcoin-style property that **each unit of work has exactly one owner**, while
   remaining open to anyone who joins.
5. No global registry is required to join. A registry *may* exist later for
   reputation (Phase 3), as an append-only list on-chain.

Sybil note: uniqueness is per-hardware, not per-human. Where a duty requires
sybil resistance (e.g. relay quorum), the duty is gated by stake or by Stellar
account age — decisions documented per duty in later revisions.

## 4. Wallets and key phrases (self-custody)

- Wallet creation happens **on the user's device**: a standard Stellar keypair and
  24-word mnemonic are generated client-side during onboarding.
- The key phrase is shown once and **never transmitted** — not to nodes, not to
  Rectangle, not to any API. There is no recovery service; the phrase is the wallet.
- Optional local hardening: encrypt the seed in IndexedDB with AES-256-GCM under a
  device PIN (same scheme the engine uses for custodial seeds at rest).
- Custodial bank-rail accounts (issuer, treasury) remain engine-side and auditable
  on Horizon; the mesh never mixes user keys with custodial keys.
- The miniapp follows the same rule: it *reads* balances for a public key you pass
  it; it never asks for a secret key. Signing happens in the wallet layer (Phase 2
  WASM wallet engine), not in a page.

## 5. Node duties by phase

### Phase 1 (live) — mirror nodes
- Serve and verify the public data channel (`data/*.json` in this repository).
- Check attestation chains locally: re-hash the chain, compare the published
  figures against Horizon (issuer account, treasury account) — verification needs
  no trust in this site, only in arithmetic.
- Every browser that opens this site already performs the read half of this duty.

### Phase 2 (next) — contributing nodes (reference: `pesarail-node`)
- Run the zero-database indexer (`pesarail-node`, MIT): derive pUSD/PESA state from
  chain events only, cache in browser storage, relay claims.
- Sign contributed activity with the node identity (§3).
- Exchange peer lists and snapshots over WebRTC data channels; gossip, verify,
  keep the best valid snapshot.
- Signed control surfaces: partner and ops mutations become signed transactions
  attributable to a node key — replacing today's unlisted-URL console with
  capability, not obscurity.

### Phase 3 — full mesh
- Relay transport replaces the scheduled GitHub Actions job for **freshness**
  (Actions remain as the durable public archive).
- Node quorum verifies each attestation push before it is archived here.
- Developer SDK (`@pesarail/mesh`): embed a node, a wallet, or the attestation
  verifier in any product. Partners build on the protocol; Rectangle stays the
  creator and the attestation authority.

## 6. Data contracts (open channel)

| Schema | File | Producer | Consumers |
|---|---|---|---|
| `mesh.prices/v1` | `data/prices.json` | scheduled relay (public sources) | public site, miniapp, any developer |
| `mesh.activities/v1` | `data/activities.json` | scheduled relay (Horizon) | public site, miniapp, control console |
| `mesh.attestation/v1` | `data/attestation.json` | PesaRail engine (Contents API push) | everyone — this is the proof-of-reserves channel |
| `mesh.partners/v1` | `data/partners.json` | ops console (signed commit) | public site, control console |

Rules: schemas are append-only (`v1` fields never renamed); every snapshot carries
`updatedAt` and a `source` block; anything that cannot be fetched is `null` — the
channel never invents numbers.

## 7. Verification protocol (any node, any developer)

1. `GET horizon.stellar.org/assets?asset_code=PUSD&asset_issuer=GBP6BIB…`
   → live authorized supply and holder count.
2. `GET horizon.stellar.org/accounts/GDGMXKVU…` → custodial treasury balances.
3. `GET this-site/data/attestation.json` → published backing and coverage.
4. Compare: on-chain coverage = total reserves ÷ on-chain supply. The published gap
   is disclosed, not hidden — a node that finds a discrepancy publishes it.

## 8. Threat model notes

- **Unlisted ≠ authenticated.** The Phase 1 control console is an unlisted URL with
  noindex; its only mutation path requires an ops-scoped PAT held in the operator's
  browser. Phase 2 replaces URL obscurity with per-node signatures.
- **Browser storage is not a vault.** Node identity keys may be regenerated; only
  *wallet* keys matter, and those never touch storage unencrypted.
- **Relay tampering.** Git history is the tamper-evident layer: every snapshot is a
  signed commit; rewrites are visible. Nodes verify against Horizon anyway (§7).
- **Availability.** Pages CDN + Horizon + browsers: no single rented box to suspend
  (the Render sunset proved the point — the site stayed up because it stopped
  depending on one).

## 10. The Telegram relay node (live, 2026-12-15)

Phase 1's first *contributing* node is not a browser — it is the Actions runner
that executes `ops/cpp/mesh-relay.cpp` on a schedule (`mesh-relay.yml`). It
demonstrates every node property of this spec:

- **uniqueness** — each run is an ephemeral node with its own poll offset state
  (Actions cache) and a git identity in the commit history;
- **openness** — everything it reads is public (`data/*.json`, Horizon); its
  only stateful write is `data/bot-registry.json`, committed publicly;
- **user-resource program** — the *user resource* here is the free Actions
  runner of a public repository; Phase 2 generalizes this to any contributor's
  hardware running the same one-shot cycle locally (`--offset-file` state on
  their own disk, same public data channel, same git commit interface);
- **Stellar as the realtime database** — balances, supply, attestation cross-
  checks all resolve against Horizon at answer time; the repo snapshots are
  only a cache the node is honest about (failed fetch ⇒ "source failed", never
  stale fiction).

Command surface: `/start /app /prices /stats /attestation /link /balance /bridge`.
The miniapp button on every reply binds the Telegram channel to the web channel —
one identity, both front doors.

## 11. Implementations

| Component | Repo | License | Status |
|---|---|---|---|
| Public face + data channel + miniapp | `fe99lo/pesarail-mesh` (this repo) | public data channel | live |
| Telegram relay node (C++17) | this repo `ops/cpp/mesh-relay.cpp` | public | live (wiring: CEO desk) |
| TON observer node (C++17) | this repo `ops/cpp/ton-bridge-watch.cpp` (imported from engine `ops/cpp/`) | public | live |
| Issuer domain signer (C++17) | this repo `ops/cpp/stellar-set-domain.cpp` (imported from engine `ops/cpp/`) | public | ready (CEO op) |
| Reference node (indexer, claim relay) | `fe99lo/PesaRail → pesarail-node/` | MIT | live for PESA rails |
| Engine (attestation, mint/burn, bank rails) | `fe99lo/PesaRail` (private) | proprietary — opening planned | live |
| Miniapp | this repo `/miniapp/` | public page | live |

*Rectangle, 2026 — Nairobi. The rails behind pUSD.*
