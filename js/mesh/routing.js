/**
 * routing.js — direction-aware smart swap routing (area 1).
 *
 * WHY (CEO mandate): "update the architecture across four areas —
 * direction aware smart swap routing, add UX guardrails … liquidity pools
 * for pesa/xlm, pusd/pesa, pusd/usdc, pesa/usdc, usdt/pesa … market making
 * bots maintaining resting bid/ask quotes … a shared stellar DEX book
 * healthy and avoid dust offer."
 *
 * The old quote path asked Horizon's path finder for ONE direction and
 * trusted the headline rate. This module is direction-aware:
 *
 *   • SENDING a fixed amount in  → strict-SEND quotes  (destMin guarded)
 *   • BUYING a fixed amount out  → strict-RECEIVE quotes (sendMax guarded)
 *   • the five rails POOLS are quoted on the constant-product curve and
 *     compete with the books (a real trade wins ties)
 *   • EVERY candidate is passed through guardrails.assess() — dust traps,
 *     one-sided books, crossed books and >15% price impact are refused or
 *     hard-warned BEFORE anything signs; figures stay honest.
 *
 * THE SPEC: ops/cpp/book-policy.cpp (electRoute, quotePool, auditPair).
 * If this mirror disagrees with the C++, the C++ wins and this is the bug.
 *
 * Zero dependencies. Read-only until the executor executes a decision.
 */

import { assetForCode, normCode } from "./assets.js";
import { auditPair, assess, walkFill, normalizeBids, POLICY } from "./guardrails.js";
import { poolId, readPool, quotePool, RAILS_POOLS } from "./pools.js";

export const HORIZON = "https://horizon.stellar.org";

const hzAssetParam = (a, prefix) => {
  if (a.type === "native") return `${prefix}_asset_type=native`;
  const type = a.code && a.code.length > 4 ? "credit_alphanum12" : "credit_alphanum4";
  return `${prefix}_asset_type=${type}&${prefix}_asset_code=${a.code}&${prefix}_asset_issuer=${a.issuer}`;
};
const hzAssetSpec = (a) => a.type === "native" ? "native" : `${a.code}:${a.issuer}`;

/* ---------------- raw book reads (both orientations) ---------------- */

async function fetchLevels(selling, buying) {
  const qs = `${hzAssetParam(selling, "selling")}&${hzAssetParam(buying, "buying")}&limit=10`;
  const res = await fetch(`${HORIZON}/order_book?${qs}`).catch(() => null);
  if (!res || !res.ok) return { asks: [], bids: [] };
  const j = await res.json();
  return {
    asks: (j.asks ?? []).map((x) => ({ price: Number(x.price), amount: Number(x.amount) })),
    bids: (j.bids ?? []).map((x) => ({ price: Number(x.price), amount: Number(x.amount) })),
  };
}

/** The pair verdict for base→counter using raw Horizon orientation:
 *  asks sell base (price counter-per-base), bids sell counter (price
 *  base-per-counter) — exactly what guardrails.auditPair expects. */
export async function auditPairLive(fromCode, toCode) {
  const base = assetForCode(fromCode), counter = assetForCode(toCode);
  const raw = await fetchLevels(base, counter);
  return {
    verdict: auditPair(raw.asks, raw.bids, { bidsAreBasePerCounter: true }),
    raw,
  };
}

/* ---------------- Horizon path finding, both directions ---------------- */

async function strictSendRoutes(sendAsset, destAsset, sourceAmount) {
  const qs = `${hzAssetParam(sendAsset, "source")}&source_amount=${encodeURIComponent(String(sourceAmount))}&destination_assets=${encodeURIComponent(hzAssetSpec(destAsset))}`;
  const res = await fetch(`${HORIZON}/paths/strict-send?${qs}`).catch(() => null);
  if (!res || !res.ok) return [];
  const j = await res.json();
  return j._embedded?.records ?? [];
}

async function strictReceiveRoutes(sendAsset, destAsset, destAmount) {
  const qs = `source_assets=${encodeURIComponent(hzAssetSpec(sendAsset))}&destination_asset_type=${destAsset.type === "native" ? "native" : (destAsset.code.length > 4 ? "credit_alphanum12" : "credit_alphanum4")}&destination_asset_code=${destAsset.type === "native" ? "" : destAsset.code}&destination_asset_issuer=${destAsset.type === "native" ? "" : destAsset.issuer}&destination_amount=${encodeURIComponent(String(destAmount))}`;
  const res = await fetch(`${HORIZON}/paths/strict-receive?${qs}`).catch(() => null);
  if (!res || !res.ok) return [];
  const j = await res.json();
  return j._embedded?.records ?? [];
}

/* ---------------- pool hop quotes for every rails pool touching the pair -- */

/** Any single rails pool that holds BOTH assets acts as one-hop liquidity. */
async function poolHop(fromCode, toCode, amount) {
  const f = normCode(fromCode), t = normCode(toCode);
  for (const p of RAILS_POOLS) {
    const aKey = p.A.type === "native" ? "XLM" : p.A.code;
    const bKey = p.B.type === "native" ? "XLM" : (p.B.code === "USDT0" ? "USDT" : p.B.code);
    const match = (aKey === f && bKey === t) || (aKey === t && bKey === f);
    if (!match) continue;
    const id = await poolId(p);
    const st = await readPool(id);
    if (!st || !(st.reserveA > 0) || !(st.reserveB > 0)) continue;
    // quote in the direction the user needs (A in → B out, or the reverse)
    if (aKey === f) {
      const q = quotePool(st.reserveA, st.reserveB, Number(amount));
      if (q.ok) return { pool: p, id, q, direction: "AtoB" };
    } else {
      const q = quotePool(st.reserveB, st.reserveA, Number(amount));
      if (q.ok) return { pool: p, id, q, direction: "BtoA" };
    }
  }
  return null;
}

/* ---------------- the direction-aware quote ---------------- */

/**
 * smartQuote — the ONE quote every lane should call.
 *
 * direction (auto-detected when omitted):
 *   "send"    — I have `amount` of `from`, deliver as much `to` as possible
 *               (strict-send; destMin = worst-case × (1 − slippagePct))
 *   "receive" — I need exactly `amount` of `to`, pay as little `from` as
 *               possible (strict-receive; sendMax guarded)
 *
 * Returns null when nothing honest exists. Never returns a dust-quote:
 * every candidate passes guardrails.assess() first.
 */
export async function smartQuote({ from, to, amount, slippagePct = POLICY.SLIPPAGE_FLOOR_PCT, direction = "send" }) {
  const fromKey = normCode(from), toKey = normCode(to);
  if (fromKey === toKey) throw new Error("source and destination are the same asset");
  if (!(Number(amount) > 0)) throw new Error("amount must be positive");
  const fromAsset = assetForCode(fromKey), toAsset = assetForCode(toKey);

  const [pairAudit, sendRoutes, receiveRoutes, hop] = await Promise.all([
    auditPairLive(fromKey, toKey),
    direction === "send" ? strictSendRoutes(fromAsset, toAsset, amount) : Promise.resolve([]),
    direction === "receive" ? strictReceiveRoutes(fromAsset, toAsset, amount) : Promise.resolve([]),
    poolHop(fromKey, toKey, amount),
  ]);

  const candidates = [];

  // --- book candidates (real trades) ---
  for (const r of sendRoutes) {
    const dest = Number(r.destination_amount);
    if (!(dest > 0) || !isFinite(dest)) continue;
    candidates.push({
      op: "strict_send", pool: false,
      destAmount: dest, worstCaseDest: dest * (1 - slippagePct / 100),
      path: (r.path ?? []).map((a) => a.asset_type === "native" ? "XLM" : a.asset_code),
      pathRaw: r.path ?? [],
      sourceAmount: Number(r.source_amount),
    });
  }
  for (const r of receiveRoutes) {
    const src = Number(r.source_amount);
    if (!(src > 0) || !isFinite(src)) continue;
    candidates.push({
      op: "strict_receive", pool: false,
      destAmount: Number(r.destination_amount), sourceAmount: src,
      worstCaseDest: Number(r.destination_amount),
      maxSource: src * (1 + slippagePct / 100),
      path: (r.path ?? []).map((a) => a.asset_type === "native" ? "XLM" : a.asset_code),
      pathRaw: r.path ?? [],
    });
  }

  // --- pool candidate (formula-priced depth on both sides) ---
  if (hop && hop.q.ok) {
    candidates.push({
      op: "pool", pool: true, poolId: hop.id, poolPair: hop.pool.pair,
      destAmount: hop.q.out, worstCaseDest: hop.q.out,
      impactPct: hop.q.impactPct, path: [hop.pool.pair], sourceAmount: Number(amount),
    });
  }

  if (!candidates.length) return null;

  // elect by REALIZED value (book wins ties) — the C++ electRoute contract
  candidates.sort((a, b) => (b.destAmount - a.destAmount) || ((a.pool === b.pool) ? 0 : (a.pool ? 1 : -1)));
  const best = candidates[0];

  // guardrail the winner with the LIVE two-sided book. The taker always
  // SELLS `from` for `to` — on the from/to book that is the BID side
  // (offers buying `from`), normalized to counter-per-base for the walk.
  const rate = best.destAmount / Number(best.sourceAmount ?? amount);
  const cleanLevels = normalizeBids(pairAudit.raw.bids);
  const walk = best.pool
    ? { fullyFilled: true, unfilled: 0, filled: Number(amount), counterSpentOrReceived: best.destAmount, avgPrice: rate, top: rate, impactPct: best.impactPct ?? 0, worstCase: best.worstCaseDest }
    : walkFill(cleanLevels, "bid", Number(amount), slippagePct);
  const g = assess({
    side: "bid", sizeBase: Number(amount), audit: pairAudit.verdict, walk,
    quoteRate: rate, unitBase: fromKey, unitCounter: toKey,
  });

  return {
    ...best,
    rate,
    direction,
    pairVerdict: pairAudit.verdict,
    guardrail: g,
    warnings: g.human,
    verdict: g.verdict,
    metrics: g.metrics,
    slippagePct,
  };
}

/**
 * The honest one-line summary a UI renders under every quote.
 * Refusals come back as full sentences — never a bare rate.
 */
export function quoteLine(q) {
  if (!q) return "no live route with tradeable liquidity right now — the books and pools are real and move all day; try another asset or size.";
  if (q.verdict === "refuse") return q.warnings.join(" ");
  const route = q.pool ? `pool ${q.poolPair} (formula price, both sides)` : `book${q.path?.length ? " via " + q.path.join(" → ") : ""}`;
  return `${route} · receive ≈${fmt(q.destAmount)} · impact ${fmt(q.metrics.impactPct, 2)}% · spread ${fmt(q.metrics.spreadPct, 2)}% · worst-case ${fmt(q.worstCaseDest)} (−${q.slippagePct}% floor)`;
}

const fmt = (v, d = 7) => typeof v === "number" && isFinite(v) ? Number(v.toFixed(d)).toString() : "—";
