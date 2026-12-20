/**
 * guardrails.js — the UX guard layer for every rails trade (area 2).
 *
 * WHY (CEO mandate): users were hitting dust traps and seeing figures that
 * deceive on value. This module is the finance-reviewer that sits between a
 * quote and the user: it sanitizes the book, walks the REAL fill, and
 * classifies every trade into ok / warn / refuse with sentences a human can
 * act on — before anything signs.
 *
 * THE SPEC: ops/cpp/book-policy.cpp (book-policy-tests.cpp). If this mirror
 * disagrees with the C++, the C++ wins and this file is the bug.
 *
 * Units contract (one pair = base quoted against counter):
 *   - prices are COUNTER per 1 BASE (e.g. XLM per PESA).
 *   - ask levels { price, amount: base units }.
 *   - Horizon bid levels arrive base-per-counter with counter amounts —
 *     normalizeBids() inverts them exactly like the C++ kernel.
 *
 * Zero dependencies. Read-only. No keys, no custody.
 */

/* ---------------- policy constants (mirror of book-policy.h) ---------------- */

export const POLICY = {
  MIN_SANE_PX: 0.01,          // counter-per-base dust floor for a level
  MIN_LEVEL_NOTIONAL: 0.1,    // counter units — a smaller level is dust
  MIN_MM_NOTIONAL: 1.0,       // a resting offer below this is a dust offer
  ARTIFACT_PX: 2100000000.0,  // INT32_MAX-class artifact detector
  LEVEL_BAND_LOW: 0.5,
  LEVEL_BAND_HIGH: 2.0,
  MIN_DEPTH_COUNTER: 5.0,     // a side must carry this value to be tradeable
  MAX_SPREAD_PCT: 10.0,       // beyond this the pair is a dust trap
  MAX_IMPACT_PCT: 15.0,       // realized-vs-top beyond this is a hard warning
  SLIPPAGE_FLOOR_PCT: 2.0,    // the standard destMin floor on any fill
};

export const HEALTH = {
  HEALTHY: "HEALTHY",
  THIN: "THIN",
  ONE_SIDED: "ONE_SIDED",
  DUST_TRAP: "DUST_TRAP",
  CROSSED: "CROSSED",
};

/* ---------------- book hygiene (mirror of book-policy.cpp) ---------------- */

/** Invert Horizon bid levels (base-per-counter, counter amounts). */
export function normalizeBids(bidsAsServed) {
  const out = [];
  for (const l of bidsAsServed || []) {
    const px = Number(l.price), amt = Number(l.amount);
    if (!(px > 0)) continue;
    out.push({ price: 1 / px, amount: amt * px });
  }
  out.sort((a, b) => b.price - a.price);
  return out;
}

/** Drop dust / artifact / band-violating / sub-notional levels. */
export function sanitizeLevels(levels, refPx, minSanePx = POLICY.MIN_SANE_PX) {
  const out = [];
  for (const l of levels || []) {
    const px = Number(l.price), amt = Number(l.amount);
    if (!isFinite(px) || !isFinite(amt)) continue;
    const notional = px * amt;
    if (px < minSanePx) continue;
    if (px >= POLICY.ARTIFACT_PX) continue;
    if (notional < POLICY.MIN_LEVEL_NOTIONAL) continue;
    if (refPx > 0 && (px < refPx * POLICY.LEVEL_BAND_LOW || px > refPx * POLICY.LEVEL_BAND_HIGH)) continue;
    out.push({ price: px, amount: amt });
  }
  return out;
}

/** The two-sided verdict for one pair. asks/bids are RAW Horizon levels for
 *  the pair orientation; bidIsBasePerCounter mirrors Horizon's bid prices. */
export function auditPair(askLevels, bidLevels, {
  bidsAreBasePerCounter = true,
  minSanePx = POLICY.MIN_SANE_PX,
  minNotional = POLICY.MIN_LEVEL_NOTIONAL,
  minDepthCounter = POLICY.MIN_DEPTH_COUNTER,
  maxSpreadPct = POLICY.MAX_SPREAD_PCT,
} = {}) {
  const asks = sanitizeLevels(askLevels, 0, minSanePx).sort((a, b) => a.price - b.price);
  const bids = sanitizeLevels(bidsAreBasePerCounter ? normalizeBids(bidLevels) : bidLevels, 0, minSanePx);
  const bestAsk = asks.length ? asks[0].price : 0;
  const bestBid = bids.length ? bids[0].price : 0;
  let askDepth = 0, bidDepth = 0;
  for (const l of asks) askDepth += l.price * l.amount;
  for (const l of bids) bidDepth += l.price * l.amount;

  if (bestAsk > 0 && bestBid > 0 && bestBid >= bestAsk) {
    return { health: HEALTH.CROSSED, bestAsk, bestBid, mid: 0, spreadPct: 0, askDepth, bidDepth, note: "book is crossed (best bid ≥ best ask) — never quote into it" };
  }
  const noAsk = bestAsk <= 0 || askDepth < minNotional;
  const noBid = bestBid <= 0 || bidDepth < minNotional;
  if (noAsk || noBid) {
    const note = noAsk && noBid ? "no tradeable depth on either side"
      : noAsk ? "no tradeable ask depth"
      : "no tradeable bid depth — selling market into this pair is a dust trap";
    const mid = bestAsk > 0 && bestBid > 0 ? (bestAsk + bestBid) / 2 : 0;
    const spreadPct = mid > 0 ? (bestAsk - bestBid) / mid * 100 : 0;
    return { health: HEALTH.ONE_SIDED, bestAsk, bestBid, mid, spreadPct, askDepth, bidDepth, note };
  }
  const mid = (bestAsk + bestBid) / 2;
  const spreadPct = (bestAsk - bestBid) / mid * 100;
  if (spreadPct > maxSpreadPct) {
    return { health: HEALTH.DUST_TRAP, bestAsk, bestBid, mid, spreadPct, askDepth, bidDepth, note: "spread beyond policy — the side a user hits is dust-class" };
  }
  const thinBid = bidDepth < minDepthCounter, thinAsk = askDepth < minDepthCounter;
  if (thinBid || thinAsk) {
    return {
      health: HEALTH.THIN, bestAsk, bestBid, mid, spreadPct, askDepth, bidDepth,
      note: thinBid
        ? "two-sided but the bid side is thin — market sells hit dust: quote with impact warnings, or rest a limit"
        : "two-sided but the ask side is thin — market buys hit dust: quote with impact warnings",
    };
  }
  return { health: HEALTH.HEALTHY, bestAsk, bestBid, mid, spreadPct, askDepth, bidDepth, note: "two-sided market within policy" };
}

/* ---------------- the honest fill walk ---------------- */

/** Walk the sanitized book for a taker size. side "ask" = taker buys base
 *  (walks asks); side "bid" = taker sells base (walks bids).
 *  Returns the REALIZED numbers: average price, worst-case minOut for the
 *  slippage floor, fill completeness, price impact vs top. */
export function walkFill(cleanLevels, side, sizeBase, slippagePct = POLICY.SLIPPAGE_FLOOR_PCT) {
  const levels = (cleanLevels || []).slice().sort((a, b) => side === "ask" ? a.price - b.price : b.price - a.price);
  const top = levels.length ? levels[0].price : 0;
  let remaining = Number(sizeBase), counter = 0, filled = 0;
  for (const l of levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.amount);
    counter += take * l.price;
    filled += take;
    remaining -= take;
  }
  const fullyFilled = remaining <= 1e-12;
  const avgPrice = filled > 0 ? counter / filled : 0;
  // direction: a BUY pays more per unit than top; a SELL receives less per unit
  const impactPct = top > 0 && filled > 0 ? Math.abs(avgPrice - top) / top * 100 : 0;
  const worstCase = fullyFilled && avgPrice > 0
    ? (side === "ask" ? counter * (1 + slippagePct / 100) : counter * (1 - slippagePct / 100))
    : 0;
  return { fullyFilled, unfilled: Math.max(remaining, 0), filled, counterSpentOrReceived: counter, avgPrice, top, impactPct, worstCase };
}

/* ---------------- the verdict ---------------- */

/** Assess one trade BEFORE signing. Inputs are honest raw numbers.
 *  Returns { verdict: "ok"|"warn"|"refuse", reasons[], metrics, human[] }.
 *  `human` lines are UI-ready; never show a rate this module refused. */
export function assess({ side, sizeBase, audit, walk, quoteRate, unitBase = "", unitCounter = "" }) {
  const reasons = [], human = [];
  const metrics = {
    avgPrice: walk.avgPrice, top: walk.top, impactPct: walk.impactPct,
    spreadPct: audit.spreadPct, realized: walk.counterSpentOrReceived,
    worstCase: walk.worstCase, health: audit.health,
  };
  if (!walk.fullyFilled) {
    reasons.push("insufficient_depth");
    human.push(`the book only absorbs ${fmtN(walk.filled)} ${unitBase} of your ${fmtN(sizeBase)} — the remaining ${fmtN(walk.unfilled)} ${unitBase} would not fill. Trade the size the book can carry, or split it.`);
  }
  if (audit.health === HEALTH.CROSSED) {
    reasons.push("crossed_book");
    human.push("the live book is crossed — trading now would print a broken price. Wait for the maker to heal the book.");
  }
  if (audit.health === HEALTH.ONE_SIDED) {
    reasons.push("one_sided");
    if (side === "bid") human.push(`${audit.note}. Rest a limit order at your price instead of selling into nothing.`);
    else human.push(`${audit.note}. Nothing to buy right now at a sane price.`);
  }
  if (audit.health === HEALTH.DUST_TRAP) {
    reasons.push("dust_trap");
    human.push(`${audit.note} Refused: this fill would vaporize value.`);
  }
  if (walk.impactPct > POLICY.MAX_IMPACT_PCT) {
    reasons.push("price_impact");
    human.push(`this size moves the market ${fmtN(walk.impactPct, 1)}% (average ${fmtN(walk.avgPrice, 6)} vs top ${fmtN(walk.top, 6)} ${unitCounter} per ${unitBase}). Shrink the amount or split it.`);
  }
  if (walk.fullyFilled && walk.counterSpentOrReceived < POLICY.MIN_LEVEL_NOTIONAL) {
    reasons.push("dust_notional");
    human.push(`the whole trade is worth under ${POLICY.MIN_LEVEL_NOTIONAL} ${unitCounter} — that is dust, and dust trades deceive more than they pay.`);
  }
  const refuse = reasons.some(r =>
    r === "crossed_book" || r === "dust_trap" || r === "one_sided" ||
    r === "insufficient_depth" || r === "dust_notional");
  const verdict = refuse ? "refuse" : reasons.length ? "warn" : "ok";
  if (verdict === "ok" && quoteRate > 0) {
    human.push(`fill at ≈${fmtN(walk.avgPrice, 6)} ${unitCounter} per ${unitBase} · impact ${fmtN(walk.impactPct, 2)}% · spread ${fmtN(audit.spreadPct, 2)}% · worst-case protects ${fmtN(walk.worstCase, 6)} ${unitCounter} (−${POLICY.SLIPPAGE_FLOOR_PCT}% floor)`);
  }
  return { verdict, reasons, metrics, human };
}

/** Display guard: never surface a rate computed from dust. Returns null when
 *  the number must not be shown. */
export function honestRate(rate, minSanePx = POLICY.MIN_SANE_PX) {
  if (!isFinite(rate) || rate <= 0 || rate < minSanePx || rate >= POLICY.ARTIFACT_PX) return null;
  return rate;
}

const fmtN = (v, d = 7) => {
  if (typeof v !== "number" || !isFinite(v)) return "—";
  let s = v.toFixed(d);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
};
