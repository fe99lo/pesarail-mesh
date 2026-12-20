# Reserve methodology — how the numbers behind pUSD are produced, and who confirms them

This document exists so that no figure on rectangle.co.ke ever needs to be taken on trust. It explains, in plain language, what each reserve number means, how it is produced, what basis it stands on today, and what evidence upgrades it. Where a proof is not yet in place, the document says so — the honest gap list is part of the methodology.

---

## 1. The three reserve figures

| Figure | What it is | Where anyone can check it |
| --- | --- | --- |
| **On-chain circulation** ($7,694,549.77, seq 3) | How many pUSD actually exist on the public Stellar network right now | Any Stellar explorer; recomputed live on the homepage |
| **Fiat backing** ($7,865,470.52, seq 3) | Money held in bank accounts behind pUSD, compiled by the engine into the signed attestation snapshot | `data/attestation.json` — hash-chained; **itemized event by event in `data/reserve-events.json` (21 proven events)** |
| **Total recorded backing** ($7,892,176.04, seq 3) | Fiat backing plus on-chain reserves ($7,865,470.52 proven fiat + $26,705.52 recorded on the ledger awaiting provenance — the same amount as the disclosed reconciliation gap) | Same snapshot, same basis labelling |

**Coverage** is backing ÷ circulation, stated on two bases: *on-chain* (102.5% — every unit that exists on the network is covered, with a 2.5% buffer) and *all-sources* (99.66% — the wider ledger basis, which still carries a disclosed $26,705.52 reconciliation gap).

## 2. The basis matrix — what "proof" means for each figure

A number is only as strong as its evidentiary basis, so every figure carries its basis with it:

1. **Public-ledger basis (strongest, needs no trust in us).** On-chain circulation is counted from the public Stellar network. Anyone can recompute it at any minute; no attestation is involved.
2. **Transaction-evidenced basis (today's basis for fiat backing).** The fiat figure is compiled by the Rectangle engine — and it is itemized: `data/reserve-events.json` publishes every reserve transaction that makes it up (21 proven events), each pairing a **bank debit reference** (type WITHDRAWAL · direction DEBIT · status POSTED · integrity hash re-derived on every read, so a tampered row cannot pass) with **the mint it produced on the public Stellar ledger** (tx hash, openable on Horizon by anyone). The events sum to the figure exactly — the homepage performs the sum in front of you. The hash chain proves the record is untouched since publication; the debit evidence is the engine's ledger of record; the mints are independent of us. What is still ours until it is countersigned: the bank balances themselves — hence basis 3.
3. **Bank-confirmed basis (the upgrade in progress).** Each reserve bank signs a statement — see the template below — naming the account, the balance as of a dated snapshot, and that the funds are free of liens and encumbrances. Signed confirmations are published verbatim in `data/attestation.json → bankConfirmations`. Until a bank signs, that array stays empty; no confirmation is implied.
4. **Independent audit (engagement phase).** The auditor's letter will be published verbatim when complete. Until then no audit is claimed.

## 3. Bank confirmation template

Each institution's signed statement carries, at minimum:

```
INSTITUTION:            <licensed bank name, branch>
ACCOUNT HOLDER:         <Rectangle legal entity>
ACCOUNT REFERENCE:      <masked account number — last 4 digits only>
BALANCE AS OF:          <YYYY-MM-DD, end-of-day>
CURRENCY:               USD
AMOUNT:                 <USD amount, figures and words>
LIEN/ENCUMBRANCE:       The funds are free of liens, encumbrances and
                        third-party claims, and are available for
                        immediate withdrawal.
SIGNATORY:              <name, title>
CONTACT VERIFICATION:   <institution phone/email confirmable independently>
DELIVERY:               Signed and delivered to the published attestation
                        channel, published verbatim and unedited.
```

The deliverable is the signed statement itself — not a summary, not a screenshot. Deliveries enter the attestation channel and are published inside the next sealed snapshot, so the quantum seal (see `docs/QUANTUM_LEDGER.md`) also binds them.

## 4. The transaction record — how each event is verified

`data/reserve-events.json` is the itemized record behind the fiat figure. For each event it publishes: date, reference, USD amount, KES debit amount, the institution and debit reference from the ledger of record, the debit row's integrity hash, the mint transaction hash with its Horizon link, and a running sha256 chain (`h(n) = sha256(h(n−1) | reference | amountUsd | debitRef | mintTxHash)` — recomputable with any sha256 tool; the head is sealed into the tamper-evidence ledger).

The verification rule for every counted event is the engine's own (`debit-verify`): the debit must be a POSTED WITHDRAWAL/DEBIT **and** `sha256(reference | amount | valueDate)` must reproduce the row's stored integrity hash at read time. Events that do not meet the rule are published in the same file under `disclosed` with the reason — mint-verified chain-reconstruction releases awaiting treasury resolution, and gate-refused releases (never minted, no money moved). Nothing is silently dropped.

The fiat doctrine behind the record: **KES is debited in the bank first (integrity-hashed), pUSD is minted 1:1 second** — a mint without a proven debit is refused by the release gate.

## 5. The reconciliation gap — itemized in the open

The $26,705.52 all-sources gap is disclosed item by item in `data/attestation.json → reconciliation.items`, each with a working allocation, a named owner, a status, and a target date:

- **Unlinked releases** — release memos predating the memo-discipline standard; re-linked by reference number.
- **Orphan mints** — mints whose deposit confirmations predate the audit-log schema; matched to bank statement rows one by one.
- **Mirror timing** — same-day bank settlement vs next-block on-chain skew; resolves with the daily mirror cycle.

A reconciliation gap is **not** a reserve shortfall: on the on-chain basis every circulating pUSD is covered 102.5%. It is accounting work, and it is finished in public — items move, the total is restated at each attestation, and the gap reaches zero only when every item resolves.

## 6. The reserve of risk

Distinct from the 1:1 backing of circulating pUSD, the rail holds a **risk reserve**: the buffer that keeps redemptions at par in a stress scenario.

- **Buffer today:** $197,626.27 of total reserves above on-chain circulation (2.5% over the on-chain basis).
- **Stress scenario:** 20% of circulating pUSD presented for par redemption within 30 days, against the same period's reserve flows — covered by the buffer plus the liquid tiers on the on-chain basis.
- **Redemption SLA:** par redemption inside 48 hours through the settlement corridor.
- **Liquidity tiers:** T1 same-day liquid (bank balances in the settlement corridor) → T2 weekly liquid (on-chain USDC/USDT legs) → T3 buffer (the excess over circulation, first-loss absorption before any client is touched).

## 7. Chain of custody for this document's own numbers

Every figure quoted here comes from `data/attestation.json` (seq 3, period 2026-12, published 2026-12-21), which is sealed into the quantum ledger. If the snapshot changes, the seal changes; if this document disagrees with the snapshot, the snapshot wins and this document is the bug.
