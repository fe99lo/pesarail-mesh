# Quantum ledger — post-quantum tamper-evidence for every public record

**Mandate (CEO):** "apply quantum principle to ensure security of users data, activities and record untampering … prevent attackers so that they don't compromise information."

Every public record the mesh publishes — prices, network activity, the book audit, the reserve attestation, the market-making bots' state, health, partners — is now sealed into a **hash chain signed with hash-based (Lamport one-time) signatures**, the same signature family NIST standardized for the post-quantum era (FIPS 205 / SPHINCS+). Anyone verifies the whole chain in a browser at **rectangle.co.ke/verify/** — no account, no permission, nothing to take on trust.

## Why this design

- **Quantum-resistant.** There is no number theory to attack (no ECDSA curves, no factoring). Forging a seal requires inverting SHA-256 — quantum computers do not do that efficiently (Grover halves effective strength; SHA-256 retains a 128-bit post-quantum margin, and the chain head is additionally carried as SHA-512).
- **One-time keys, forever evolving.** Signing key for sequence *n* is derived (HMAC-SHA256 from a 64-byte root seed) fresh for that sequence and never reused. Each seal publishes the *commitment* of the next sequence's key, so the entire future of the ledger is bound to today's genesis root.
- **2-of-2 signing, keylayer-consistent.** The root seed never exists whole in any one place: it is the XOR of two independent shards (`QUANTUM_SHARD_A ⊕ QUANTUM_SHARD_B`) held as separate repo secrets. One shard alone signs nothing.
- **Tamper = detect, immediately.** Any altered byte of any record changes its hash → the chain head no longer recomputes → the verify page fails loudly. History rewriting also fails: each head chains to the previous head back to the immutable genesis root (`data/quantum-root.json`).

## The two modes (honest about both)

| Mode | When | Guarantee |
| --- | --- | --- |
| `observe` | Sign shards not yet sealed | Chain + record hashes published unsigned; heads anchored by public commit history. Tamper-evident against post-hoc edits of the live files; a full history rewrite would also have to rewrite the git history, which is visible. |
| `live` | `QUANTUM_SHARD_A` + `QUANTUM_SHARD_B` sealed, genesis root created | Full post-quantum signatures with key evolution. Forging requires inverting SHA-256 **and** both shards. |

Mode is printed on every seal and on the verify page — never implied.

## Going live — the exact sequence

1. Generate two independent 64-byte shards (e.g. `openssl rand -hex 64` twice).
2. Seal them as repo secrets: `QUANTUM_SHARD_A`, `QUANTUM_SHARD_B`. Keep an offline copy of the XOR (the effective seed) in the same vault discipline as the keylayer root secret — losing both shards retires the ledger (a new genesis root starts a new chain, visibly, at seq 1).
3. Add repo variable `QUANTUM_INIT=true` for exactly one run; the workflow creates `data/quantum-root.json` (immutable genesis) and commits it. Delete the flag afterwards.
4. Every subsequent seal (after each relay cycle, twice an hour) is signed and key-evolved. The verify page flips to live mode automatically.

## Where each piece lives

| Piece | Path |
| --- | --- |
| Signing engine (Node, zero deps) | `scripts/quantum-ledger.mjs` (`--selftest` / `--init` / seal / `--verify`) |
| Browser verifier (zero deps, WebCrypto) | `js/mesh/quantum.js` |
| Public verify page | `verify.html` → **/verify/** |
| Sealed ledger state | `data/quantum-ledger.json` |
| Immutable genesis root | `data/quantum-root.json` (created once by `--init`) |
| Workflow (after each relay cycle) | `.github/workflows/quantum-seal.yml` |

## Guarantees in one paragraph, for the record

A reader with no account can, in their own browser: (1) fingerprint every public record, (2) match each fingerprint against the sealed ledger, (3) recompute the chain head, (4) check the head's hash-based signature against the published key, and (5) check that key against the commitment published one seal earlier — all the way back to the genesis root. Every step is a hash computation anyone can re-implement; the verifier is ~200 lines of dependency-free code in the site's own source. If any check fails, the page says so in plain words and names the failing step.
