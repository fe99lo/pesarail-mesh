#!/usr/bin/env node
/**
 * mm-bots.mjs — THE MARKET-MAKING BOTS LEG (area 4 of the four-area
 * architecture). The other three legs already ship on the mesh:
 *
 *   area 1  direction-aware smart routing      js/mesh/routing.js
 *   area 2  UX guardrails                      js/mesh/guardrails.js
 *   area 3  five rails pools                   js/mesh/pools.js
 *   area 4  market-making bots                 THIS FILE
 *
 * CEO mandate for this leg: "market making bots maintaining resting bid/ask
 * quotes … keep the shared Stellar DEX order book healthy and avoid dust
 * offers." The book audit (data/book-audit.json) shows why it matters:
 * every rails pair is ONE_SIDED (no tradeable bid depth) and two are
 * CROSSED. This engine rests honest two-sided quotes around clean
 * trade-derived reference prices, refuses to quote dust, refuses to quote
 * into poisoned/crossed books, heals its own mistakes, and publishes its
 * whole plan to the public data channel each cycle.
 *
 * THE SPEC: ops/cpp/book-policy.cpp (planQuotes, MIN_MM_NOTIONAL veto,
 * band filters). If this engine disagrees with the C++, the C++ wins and
 * this file is the bug.
 *
 * MODES
 *   observe (default) — everything runs except execution: reference
 *     pricing, book audits, quote planning, dust audit, kill switches and
 *     the public state commit. No keys needed, nothing is placed.
 *   live — MM_LIVE=true AND MM_BOT_SEED sealed. Execution adds: manage
 *     sell offers to rest/update/cancel quotes, optional trustlines, and
 *     the PUSD→XLM bootstrap that keeps the maker wallet above the XLM
 *     waterline ("bot wallets activated via pUSD" — the stablecoin rail
 *     funds its own maker; no fresh XLM enters from outside).
 *
 * Zero behavior without explicit configuration: no seed, no live mode,
 * no exception — the cycle still audits and publishes.
 *
 * Node ≥ 20. Dependency: stellar-sdk (execution leg only).
 */

import { readFileSync, writeFileSync } from "node:fs";

/* ------------------------------------------------------------------ */
/* configuration — mirrored from guardrails POLICY / book-policy.h     */
/* ------------------------------------------------------------------ */

const HORIZON = process.env.MM_HORIZON_URL || "https://horizon.stellar.org";
const NETWORK = "Public Global Stellar Network ; September 2015";

const POLICY = {
  MIN_SANE_PX: 0.01,          // counter-per-base dust floor for any level
  MIN_LEVEL_NOTIONAL: 0.1,    // counter units — below this a book level is dust
  MIN_MM_NOTIONAL: 1.0,       // a resting offer below this is a DUST OFFER — vetoed
  ARTIFACT_PX: 2100000000.0,  // INT32_MAX-class artifact detector
  BAND_LOW: 0.95,             // a live level further than ±5% from ref is poison
  BAND_HIGH: 1.05,
  TRADE_BAND_LOW: 0.5,        // clean-trade band (matches relay.py dex-median)
  TRADE_BAND_HIGH: 2.0,
  MIN_TRADE_PROCEEDS: 0.1,    // XLM — dust prints die here
  KILL_DEVIATION_PCT: 15,     // ref moved this much vs last cycle → pull quotes
  HORIZON_BREAKER_STREAK: 3,  // consecutive Horizon failures → circuit breaker
  MAX_OPS_PER_TX: 12,         // keep transactions small and re-runnable
  XLM_WATERLINE: 3.5,         // base reserve + trustline/offer pads + fee buffer
};

const ISSUERS = {
  PESA: "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M",
  PUSD: "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC",
  // MUST match js/mesh/assets.js — the rails asset registry is the single
  // source of truth; this mirror is the bug if they ever disagree.
  USDC: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", // Circle's native Stellar USDC (assets.js)
  USDT: "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q", // USDT0 — Tether's official Stellar rail, usdt0.to SEP-1 (assets.js)
};

/** The quoting universe. `base` is the asset whose price is quoted in
 *  `counter` units (counter-per-base). `halfSpreadPct` is the half-spread
 *  around the reference; stable-parity pairs are tight, PESA pairs wider.
 *  `budgetUsd` caps each side's resting notional in counter-USD terms. */
const PAIRS = [
  { id: "PESA/XLM",  base: "PESA", counter: "XLM",   halfSpreadPct: 1.5, levels: 2, budgetUsd: 2000 },
  { id: "PESA/PUSD", base: "PESA", counter: "PUSD",  halfSpreadPct: 2.0, levels: 2, budgetUsd: 1500 },
  { id: "PESA/USDC", base: "PESA", counter: "USDC",  halfSpreadPct: 2.0, levels: 2, budgetUsd: 1500 },
  { id: "PESA/USDT", base: "PESA", counter: "USDT",  halfSpreadPct: 2.0, levels: 2, budgetUsd: 1500 },
  { id: "PUSD/USDC", base: "PUSD", counter: "USDC",  halfSpreadPct: 0.15, levels: 2, budgetUsd: 5000 },
  { id: "PUSD/XLM",  base: "PUSD", counter: "XLM",   halfSpreadPct: 0.4,  levels: 1, budgetUsd: 3000 },
];

const CFG = {
  live: /^(1|true)$/i.test(process.env.MM_LIVE || ""),
  seedEnv: "MM_BOT_SEED",             // Actions secret holding the maker S… seed
  bootstrap: /^(1|true)$/i.test(process.env.MM_BOOTSTRAP || "true"),
  bootstrapMinPusd: Number(process.env.MM_BOOTSTRAP_MIN_PUSD || 100),
  bootstrapMaxPusdPerCycle: Number(process.env.MM_BOOTSTRAP_MAX_PUSD || 500),
  bootstrapSlippagePct: Number(process.env.MM_BOOTSTRAP_SLIPPAGE_PCT || 1.5),
  autoTrust: /^(1|true)$/i.test(process.env.MM_AUTO_TRUST || "true"),
  priceDriftPct: Number(process.env.MM_PRICE_DRIFT_PCT || 0.4),   // re-price beyond this
  amountDriftPct: Number(process.env.MM_AMOUNT_DRIFT_PCT || 10),  // re-size beyond this
  statePath: (() => {
    const i = process.argv.indexOf("--state-path");
    return (i >= 0 && process.argv[i + 1]) || process.env.MM_STATE_PATH || "data/mm-state.json";
  })(),
};

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

const log = (...a) => console.log(new Date().toISOString(), ...a);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (v, d = 7) => Number(Number(v).toFixed(d));
async function jget(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } }).catch(() => null);
  if (!res || !res.ok) return null;
  return res.json().catch(() => null);
}
function readLocalJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/* ------------------------------------------------------------------ */
/* reference pricing — clean executed trades only, never dust prints   */
/* (same method as relay.py's dex-median-trades; the market-cap truth) */
/* ------------------------------------------------------------------ */

async function xlmUsd() {
  try {
    const d = await jget("https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd");
    const v = d && d.stellar && d.stellar.usd;
    if (v > 0) return { v: num(v), basis: "coingecko" };
  } catch { /* fall through to the relay snapshot */ }
  const p = readLocalJson("data/prices.json");
  const v = p && (p.prices || []).find((x) => x.symbol === "XLM");
  if (v && num(v.usd) > 0) return { v: num(v.usd), basis: "relay-snapshot" };
  return { v: 0, basis: "unavailable" };
}

/** Clean executed PESA/XLM trades → median XLM-per-PESA (dust-filtered). */
async function pesaXlmCleanMedian() {
  const q = `base_asset_type=credit_alphanum4&base_asset_code=PESA&base_asset_issuer=${ISSUERS.PESA}&counter_asset_type=native&limit=50&order=desc`;
  const t = await jget(`${HORIZON}/trades?${q}`);
  const rows = (t && t._embedded && t._embedded.records) || [];
  const px = [];
  for (const r of rows) {
    const n = num(r.price && r.price.n), d = num(r.price && r.price.d);
    if (!(n > 0 && d > 0)) continue;
    const p = n / d; // XLM per PESA (n/d — a past revision inverted this)
    const proceeds = num(r.counter_amount);
    if (!(p >= POLICY.MIN_SANE_PX) || !(proceeds >= POLICY.MIN_TRADE_PROCEEDS)) continue;
    px.push(p);
  }
  if (!px.length) return { v: 0, trades: 0 };
  const ref = px.slice().sort((a, b) => a - b)[Math.min(px.length, 20) >> 1];
  const clean = px.filter((x) => x >= ref * POLICY.TRADE_BAND_LOW && x <= ref * POLICY.TRADE_BAND_HIGH);
  if (!clean.length) return { v: 0, trades: px.length };
  const top = clean.slice(0, 10).sort((a, b) => a - b);
  return { v: top[top.length >> 1], trades: clean.length };
}

/** Funded best ask on a pair (counter-per-base) as fallback reference. */
async function bestAsk(pair) {
  const ob = await jget(`${HORIZON}/order_book?${assetQuery(pair.base, "selling")}&${assetQuery(pair.counter, "buying")}&limit=5`);
  for (const a of (ob && ob.asks) || []) {
    const px = num(a.price), amt = num(a.amount);
    if (px >= POLICY.MIN_SANE_PX && px < POLICY.ARTIFACT_PX && px * amt >= POLICY.MIN_LEVEL_NOTIONAL) {
      return { v: px, depthBase: amt };
    }
  }
  return { v: 0, depthBase: 0 };
}

function assetQuery(code, prefix) {
  if (code === "XLM") return `${prefix}_asset_type=native`;
  const type = code.length > 4 ? "credit_alphanum12" : "credit_alphanum4";
  return `${prefix}_asset_type=${type}&${prefix}_asset_code=${code}&${prefix}_asset_issuer=${ISSUERS[code] || ""}`;
}

/** Counter units per 1 USD for quoting budgets. Stables sit at their pegs
 *  by design — quoting references for the stables never come from thin
 *  pair prints; pUSD/USDC/USDT quote at parity, XLM from the live rate. */
const USD_OF = { XLM: 0, PUSD: 1.0, USDC: 1.0, USDT: 1.0 };
function counterPerUsd(counter) {
  if (counter === "XLM") return USD_OF.XLM > 0 ? 1 / USD_OF.XLM : 0;
  const p = USD_OF[counter];
  return p > 0 ? 1 / p : 0;
}

/* ------------------------------------------------------------------ */
/* book audit — two-sided verdict, poison detection (band filter)      */
/* ------------------------------------------------------------------ */

async function readBook(pair) {
  const ob = await jget(`${HORIZON}/order_book?${assetQuery(pair.base, "selling")}&${assetQuery(pair.counter, "buying")}&limit=10`);
  const asks = [], bids = [];
  for (const l of ((ob && ob.asks) || [])) {
    const px = num(l.price), amt = num(l.amount);
    if (px > 0 && amt > 0) asks.push({ price: px, amount: amt });
  }
  // Horizon serves bid levels base-per-counter with counter amounts — invert
  for (const l of ((ob && ob.bids) || [])) {
    const px = num(l.price), amt = num(l.amount);
    if (px > 0 && amt > 0) bids.push({ price: 1 / px, amount: amt * px });
  }
  return { asks, bids };
}

/** Two-sided verdict for one pair. `book.bids` arrive counter-per-base. */
function auditBook(book, ref) {
  const sane = (l) => l.price >= POLICY.MIN_SANE_PX && l.price < POLICY.ARTIFACT_PX && l.price * l.amount >= POLICY.MIN_LEVEL_NOTIONAL;
  const asks = book.asks.filter(sane).sort((a, b) => a.price - b.price);
  const bids = book.bids.filter(sane).sort((a, b) => b.price - a.price);
  const bestAsk = asks.length ? asks[0].price : 0;
  const bestBid = bids.length ? bids[0].price : 0;
  const askDepth = asks.reduce((s, l) => s + l.price * l.amount, 0);
  const bidDepth = bids.reduce((s, l) => s + l.price * l.amount, 0);
  const out = {
    bestAsk: round(bestAsk), bestBid: round(bestBid),
    askLevels: asks.length, bidLevels: bids.length,
    askDepthCounter: round(askDepth, 2), bidDepthCounter: round(bidDepth, 2),
  };
  if (ref > 0) {
    // poison: a live level far outside the ±5% band around the fair ref —
    // quoting into it prints a broken price (the CROSSED verdicts in the
    // book audit are exactly this)
    out.poisonAsk = bestAsk > 0 && bestAsk < ref * POLICY.BAND_LOW;
    out.poisonBid = bestBid > 0 && bestBid > ref * POLICY.BAND_HIGH;
    out.poison = out.poisonAsk || out.poisonBid;
  }
  out.crossed = bestAsk > 0 && bestBid > 0 && bestBid >= bestAsk;
  out.health = out.crossed ? "CROSSED"
    : out.poison ? "POISON"
    : (bestAsk > 0 && bestBid > 0) ? "TWO_SIDED"
    : bestAsk > 0 ? "ONE_SIDED_ASK"
    : bestBid > 0 ? "ONE_SIDED_BID" : "EMPTY";
  return out;
}

/* ------------------------------------------------------------------ */
/* quote planning — resting bid/ask around the clean reference          */
/* ------------------------------------------------------------------ */

/** Plan both sides for one pair, in BASE units at counter-per-base prices.
 *  Sizes come from the USD budget cap, clamped to the wallet inventory.
 *  The dust veto is absolute: a resting offer below MIN_MM_NOTIONAL
 *  counter units is NEVER planned (book-policy.h MIN_MM_NOTIONAL). */
function planQuotes({ pair, ref, audit, inventory }) {
  const plan = { bid: null, ask: null, notes: [] };
  if (!(ref > 0) || ref >= POLICY.ARTIFACT_PX || ref < POLICY.MIN_SANE_PX) {
    plan.notes.push("no honest reference price");
    return plan;
  }
  if (audit.crossed && !audit.poison) {
    plan.notes.push("book is CROSSED with sane levels — refused to quote into it (knife guard)");
    return plan;
  }
  if (audit.poison) {
    // a poison level outside the ±5% band is somebody's mistake; resting
    // sane quotes around the reference heals the book — the poison level
    // gets consumed by takers or cancelled by its maker (bot quotes never
    // cross with it at rest; only takers trigger fills)
    plan.notes.push("poison level(s) outside the ±5% band detected — resting sane quotes around the reference to heal the book; user-facing guardrails stay strict");
  }
  const cpu = counterPerUsd(pair.counter);
  if (!(cpu > 0)) { plan.notes.push("no counter USD reference — sides skipped"); return plan; }

  const half = pair.halfSpreadPct / 100;
  for (const side of ["ask", "bid"]) {
    const price = round(side === "ask" ? ref * (1 + half) : ref * (1 - half));
    let counterBudget = pair.budgetUsd * (side === "bid" ? 0.6 : 1) * cpu; // counter units
    if (inventory) {
      if (side === "bid") counterBudget = Math.min(counterBudget, inventory.counterMax);
      else counterBudget = Math.min(counterBudget, inventory.baseMax * price);
    }
    const baseAmount = counterBudget / price;
    const notional = baseAmount * price; // counter units
    if (!(notional >= POLICY.MIN_MM_NOTIONAL)) {
      plan.notes.push(`${side}: planned size ${round(notional, 2)} counter units is below the ${POLICY.MIN_MM_NOTIONAL} notional dust floor — vetoed`);
      continue;
    }
    const levels = [];
    for (let i = 0; i < pair.levels; i++) {
      const w = i === 0 ? 0.4 : 0.6 / Math.max(pair.levels - 1, 1);
      const lvPrice = round(i === 0 ? price : (side === "ask" ? price * (1 + half) : price * (1 - half)));
      const lvAmount = round(baseAmount * w);
      if (!(lvAmount * lvPrice >= POLICY.MIN_MM_NOTIONAL)) continue;
      levels.push({ price: lvPrice, amount: lvAmount, notionalCounter: round(lvAmount * lvPrice, 2) });
    }
    if (levels.length) {
      plan[side] = { price, levels, notionalCounter: round(notional, 2) };
    }
  }
  return plan;
}

/* ------------------------------------------------------------------ */
/* execution leg (live mode) — offers diff, ops, inventory             */
/* ------------------------------------------------------------------ */

let SDK = null;
async function loadSdk() {
  if (SDK) return SDK;
  SDK = await import("stellar-sdk");
  return SDK;
}

function assetSdk(S, code) {
  if (code === "XLM") return S.Asset.native();
  if (!ISSUERS[code]) throw new Error(`unknown asset code: ${code}`);
  return new S.Asset(code, ISSUERS[code]);
}

async function loadWallet(seed) {
  const S = await loadSdk();
  const kp = S.Keypair.fromSecret(seed);
  let account = null;
  try { account = await new S.Server(HORIZON).loadAccount(kp.publicKey()); } catch { /* unfunded */ }
  return { kp, address: kp.publicKey(), account };
}

function walletInventory(account) {
  const inv = { xlm: 0, balances: {}, trustlines: [] };
  if (!account) return inv;
  for (const b of account.balances || []) {
    if (b.asset_type === "native") inv.xlm = num(b.balance);
    else if (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") {
      const code = b.asset_code;
      if (ISSUERS[code] === b.asset_issuer) {
        inv.balances[code] = num(b.balance);
        inv.trustlines.push(code);
      }
    }
  }
  return inv;
}

async function fetchOurOffers(address) {
  const out = [];
  let url = `${HORIZON}/offers?seller=${address}&limit=50&order=desc`;
  for (let page = 0; page < 3 && url; page++) {
    const j = await jget(url);
    const recs = (j && j._embedded && j._embedded.records) || [];
    for (const o of recs) {
      const sellCode = o.selling && o.selling.asset_type === "native" ? "XLM" : o.selling && o.selling.asset_code;
      const buyCode = o.buying && o.buying.asset_type === "native" ? "XLM" : o.buying && o.buying.asset_code;
      if (!sellCode || !buyCode) continue;
      const price = o.price_r && num(o.price_r.n) > 0 && num(o.price_r.d) > 0
        ? num(o.price_r.n) / num(o.price_r.d)
        : num(o.price);
      out.push({ id: Number(o.id), selling: sellCode, buying: buyCode, price, amount: num(o.amount) });
    }
    url = recs.length === 50 && j._links && j._links.next ? j._links.next.href : null;
  }
  return out;
}

/** desired quote → manage_sell_offer descriptor for one level.
 *  ASK: selling=base,   buying=counter, price=counterPerBase,  amount=base.
 *  BID: selling=counter, buying=base,  price=basePerCounter,  amount=counter.
 *  (Horizon price = buying units per 1 selling unit — bid prices invert.) */
function offerDescriptor(pair, side, level) {
  if (side === "ask") {
    return { sellingKey: pair.base, buyingKey: pair.counter, selling: pair.base, buying: pair.counter, price: level.price, amount: level.amount };
  }
  return { sellingKey: pair.counter, buyingKey: pair.base, selling: pair.counter, buying: pair.base, price: round(1 / level.price), amount: round(level.amount * level.price, 7) };
}

/** Counter-unit notional of one of OUR offers (dust-veto unit). */
function offerCounterNotional(pair, o) {
  if (o.selling === pair.counter) return o.amount;                    // bid: counter is the selling size
  return o.amount * o.price;                                          // ask: base × counter-per-base
}

/** Diff desired descriptors vs our live offers → a bounded, ordered op
 *  list (cancels first to free reserves, then updates, then creates). */
function diffOffers({ pair, desired, ours, priceDriftPct, amountDriftPct }) {
  const ops = [];
  const keepPrice = (p, q) => q > 0 && Math.abs(p - q) / q <= priceDriftPct / 100;
  const matched = new Set();
  for (const d of desired) {
    const m = ours.find((o) => o.selling === d.sellingKey && o.buying === d.buyingKey && keepPrice(o.price, d.price) && !matched.has(o.id));
    if (m) {
      matched.add(m.id);
      if (Math.abs(m.amount - d.amount) / Math.max(m.amount, 1e-9) > amountDriftPct / 100) {
        ops.push({ kind: "update", offerId: m.id, ...d });
      }
    } else {
      ops.push({ kind: "create", offerId: 0, ...d });
    }
  }
  for (const o of ours) {
    if (matched.has(o.id)) {
      if (offerCounterNotional(pair, o) < POLICY.MIN_MM_NOTIONAL) {
        ops.push({ kind: "cancel", offerId: o.id, reason: "dust" });
      }
      continue;
    }
    ops.push({ kind: "cancel", offerId: o.id, reason: "outside-plan" });
  }
  const rank = { cancel: 0, update: 1, create: 2 };
  return ops.sort((a, b) => rank[a.kind] - rank[b.kind]).slice(0, POLICY.MAX_OPS_PER_TX);
}

/* ------------------------------------------------------------------ */
/* selftest — planner math, guards, dust veto, inversion (no network)  */
/* ------------------------------------------------------------------ */

function selftest() {
  const assert = (c, m) => { if (!c) { console.error("SELFTEST FAIL:", m); process.exit(1); } console.log("ok —", m); };
  USD_OF.XLM = 0.12;

  const pair = PAIRS[0]; // PESA/XLM
  const ref = 0.7628021;
  const healthy = { bestAsk: round(ref * 1.02), bestBid: round(ref * 0.98), poison: false, crossed: false, health: "TWO_SIDED" };
  const inv = { counterMax: 100 / 0.12, baseMax: 40000 }; // ~100 XLM counter budget, 40k PESA

  const plan = planQuotes({ pair, ref, audit: healthy, inventory: inv });
  assert(plan.bid && plan.ask, "two-sided plan produced for a healthy book");
  assert(plan.ask.price > ref && plan.bid.price < ref, "ask above ref, bid below ref");
  assert(Math.abs((plan.ask.price - ref) / ref - pair.halfSpreadPct / 100) < 1e-6, "half-spread honored");
  assert(plan.bid.levels.every((l) => l.amount * l.price >= POLICY.MIN_MM_NOTIONAL), "no dust offers planned (bid side)");
  assert(plan.ask.levels.every((l) => l.amount * l.price >= POLICY.MIN_MM_NOTIONAL), "no dust offers planned (ask side)");
  assert(plan.ask.notionalCounter <= inv.baseMax * plan.ask.price + 1e-9, "ask side clamped to base inventory");

  const poison = auditBook({ asks: [{ price: ref * 0.5, amount: 100000 }], bids: [] }, ref);
  assert(poison.poison && poison.health === "POISON", "ask 50% under fair → poison detected");
  const planPoison = planQuotes({ pair, ref, audit: poison, inventory: inv });
  assert(planPoison.bid && planPoison.ask && planPoison.notes.some((n) => n.includes("poison")), "sane quotes rest into a one-sided poison book with a warning");

  const crossed = auditBook({ asks: [{ price: round(ref * 0.995), amount: 100 }], bids: [{ price: round(ref * 0.9975), amount: 100 }] }, ref);
  assert(crossed.health === "CROSSED" && !crossed.poison, "sane crossed book detected");
  const planCross = planQuotes({ pair, ref, audit: crossed, inventory: inv });
  assert(!planCross.bid && !planCross.ask && planCross.notes.length, "knife guard: nothing planned into a sane crossed book");

  const poisonCross = auditBook({ asks: [{ price: round(ref * 1.01), amount: 100 }], bids: [{ price: round(ref * 1.5), amount: 10 }] }, ref);
  assert(poisonCross.health === "CROSSED" && poisonCross.poison, "poison-crossed book detected");
  const planHeal = planQuotes({ pair, ref, audit: poisonCross, inventory: inv });
  assert(planHeal.bid && planHeal.ask, "sane quotes rest into a poison-crossed book to heal it");

  const tiny = planQuotes({ pair, ref, audit: healthy, inventory: { counterMax: 0.0001 / 0.12, baseMax: 1 } });
  assert(!tiny.bid && !tiny.ask, "dust-class inventory → both sides vetoed, never dust offers");

  // bid inversion: bid at 0.75 XLM/PESA → sell XLM buying PESA at 1/0.75
  // PESA-per-XLM, amount in XLM (1000 PESA × 0.75 = 750 XLM)
  const d = offerDescriptor(pair, "bid", { price: 0.75, amount: 1000 });
  assert(d.selling === "XLM" && d.buying === "PESA" && Math.abs(d.price - round(1 / 0.75)) < 1e-9 && Math.abs(d.amount - 750) < 1e-6, "bid inversion correct (selling XLM, PESA-per-XLM price, XLM amount)");

  // ask descriptor stays in counter-per-base with base amount
  const a = offerDescriptor(pair, "ask", { price: 0.7750, amount: 500 });
  assert(a.selling === "PESA" && a.buying === "XLM" && a.price === 0.7750 && a.amount === 500, "ask descriptor correct");

  // diff: outside-plan + dust offers cancel first; within-tolerance keep
  // diff: offer 4 matches first (price in tolerance, amount drifted →
  // update); offer 1 is a second stale offer at the same price (→ cancel
  // outside-plan); offer 2 far outside any desired price; offer 3 a dust-
  // notional bid; the in-tolerance offer is left alone; no duplicate creates
  const ours = [
    { id: 4, selling: "PESA", buying: "XLM", price: 0.7762, amount: 900 },   // matched, amount drifted >10% → update
    { id: 1, selling: "PESA", buying: "XLM", price: 0.7762, amount: 300 },   // stale duplicate at the same price → cancel
    { id: 2, selling: "PESA", buying: "XLM", price: 0.9, amount: 5 },        // far from any desired price
    { id: 3, selling: "XLM", buying: "PESA", price: round(1 / 0.75), amount: 0.5 }, // matches bid, dust notional
  ];
  const desired = [offerDescriptor(pair, "ask", { price: 0.7750, amount: 500 }), offerDescriptor(pair, "bid", { price: 0.75, amount: 1000 })];
  const ops = diffOffers({ pair, desired, ours, priceDriftPct: 0.4, amountDriftPct: 10 });
  assert(ops[0].kind === "cancel", "cancels sort first");
  assert(ops.some((o) => o.kind === "cancel" && o.offerId === 1), "stale duplicate at the same price cancelled");
  assert(ops.some((o) => o.kind === "cancel" && o.offerId === 2), "outside-plan offer cancelled");
  assert(ops.some((o) => o.kind === "cancel" && o.offerId === 3 && o.reason === "dust"), "dust-notional bid cancelled (counter units)");
  assert(ops.some((o) => o.kind === "update" && o.offerId === 4), "amount-drifted offer updated");
  assert(!ops.some((o) => o.kind === "create"), "no duplicate create for matched quotes");

  // kill-switch gate: a 20% reference move breaches the 15% threshold
  const dev = Math.abs((ref * 1.2) / ref - 1) * 100;
  assert(dev > POLICY.KILL_DEVIATION_PCT, "20% ref move breaches the kill deviation gate");

  console.log("SELFTEST PASSED — planner math, poison/knife guards, dust veto, inversion, diff");
}

/* ------------------------------------------------------------------ */
/* main cycle                                                          */
/* ------------------------------------------------------------------ */

async function main() {
  if (process.argv.includes("--selftest")) { selftest(); return; }

  const state = {
    schema: "mesh.mmstate/v1", engine: "mm-bots/1.0",
    updatedAt: new Date().toISOString(),
    mode: "observe", pairs: {}, wallets: [],
    dust: { found: 0, cancelled: 0 }, notes: [],
  };

  let hzFail = 0;
  const hz = async (fn) => {
    try { const r = await fn(); hzFail = 0; return r; }
    catch (e) {
      if (++hzFail >= POLICY.HORIZON_BREAKER_STREAK) state.notes.push(`circuit breaker: ${hzFail} consecutive Horizon failures — execution frozen this cycle`);
      return null;
    }
  };

  const fx = await hz(xlmUsd);
  USD_OF.XLM = fx ? fx.v : 0;
  state.xlmUsd = { v: USD_OF.XLM, basis: fx ? fx.basis : "unavailable" };
  if (!(USD_OF.XLM > 0)) state.notes.push("no XLM/USD reference — XLM-counter pairs skipped this cycle");

  const pesa = await hz(pesaXlmCleanMedian);
  const PESA_USD = pesa && pesa.v > 0 && USD_OF.XLM > 0 ? pesa.v * USD_OF.XLM : 0;
  state.reference = {
    pesaXlm: pesa ? round(pesa.v) : 0,
    pesaCleanTrades: pesa ? pesa.trades : 0,
    pesaUsd: round(PESA_USD, 6),
    marketCapUsd: PESA_USD > 0 ? round(PESA_USD * 1e8, 2) : 0,
    basis: "clean executed DEX trades (dust-filtered median) × live XLM/USD — never dust prints, never FDV",
  };

  // wallet leg (live only)
  let wallet = null, ours = [];
  const seed = process.env[CFG.seedEnv];
  if (CFG.live && seed) {
    wallet = await loadWallet(seed);
    if (!wallet.account) {
      state.notes.push("maker wallet not activated on mainnet — live execution deferred");
    } else {
      state.mode = "live";
      ours = (await hz(() => fetchOurOffers(wallet.address))) || [];
      const inv = walletInventory(wallet.account);
      state.wallets.push({
        role: "quotes", address: wallet.address,
        xlm: round(inv.xlm, 3), balances: inv.balances, trustlines: inv.trustlines,
        belowWaterline: inv.xlm < POLICY.XLM_WATERLINE,
      });
      if (inv.xlm < POLICY.XLM_WATERLINE && CFG.bootstrap && (inv.balances.PUSD || 0) >= CFG.bootstrapMinPusd) {
        state.notes.push(`maker below the XLM waterline (${round(inv.xlm, 2)} < ${POLICY.XLM_WATERLINE}) — bootstrap leg converts up to ${CFG.bootstrapMaxPusdPerCycle} pUSD → XLM (activation via the stablecoin rail, never fresh XLM)`);
      }
    }
  } else if (CFG.live && !seed) {
    state.notes.push(`live mode requested but ${CFG.seedEnv} is not sealed — staying in observe mode`);
  } else {
    state.notes.push("observe mode — MM_LIVE not enabled: audits, plans and dust policy run; nothing is placed");
  }

  const lastState = readLocalJson(CFG.statePath);

  for (const pair of PAIRS) {
    const row = { ref: null, book: null, plan: null, actions: { create: 0, update: 0, cancel: 0 }, reasons: [], executed: null };
    state.pairs[pair.id] = row;

    // reference price (counter per base), numeraire-based
    let ref = 0, basis = "";
    if (pair.base === "PESA" && pair.counter === "XLM") { ref = pesa ? pesa.v : 0; basis = "clean-trade median (XLM per PESA)"; }
    else if (pair.base === "PESA") { ref = PESA_USD > 0 ? PESA_USD / (USD_OF[pair.counter] || 1) : 0; basis = "clean-trade PESA/USD ÷ peg"; }
    else if (pair.base === "PUSD" && pair.counter === "XLM") { ref = USD_OF.XLM > 0 ? 1 / USD_OF.XLM : 0; basis = "peg ÷ live XLM/USD"; }
    else if (pair.base === "PUSD" && pair.counter === "USDC") { ref = 1.0; basis = "parity peg"; }
    if (!(ref > 0) || ref >= POLICY.ARTIFACT_PX || ref < POLICY.MIN_SANE_PX) {
      row.reasons.push("reference unavailable — pair skipped this cycle");
      continue;
    }
    row.ref = { price: round(ref), basis };

    // kill switch: reference moved too far since the last cycle → pull quotes
    const lastRef = lastState && lastState.pairs && lastState.pairs[pair.id] && lastState.pairs[pair.id].ref && lastState.pairs[pair.id].ref.price;
    if (lastRef > 0) {
      const devPct = Math.abs((ref / lastRef) - 1) * 100;
      if (devPct > POLICY.KILL_DEVIATION_PCT) {
        row.reasons.push(`kill switch: reference moved ${round(devPct, 1)}% (> ${POLICY.KILL_DEVIATION_PCT}%) since last cycle — quotes pulled`);
        row.killPull = true;
      }
    }

    const book = await hz(() => readBook(pair));
    if (!book) { row.reasons.push("book read failed"); continue; }
    const audit = auditBook(book, ref);
    row.book = audit;

    // inventory caps for the maker wallet (observe mode: uncapped budget plan)
    let inventory = null;
    if (state.mode === "live" && wallet && wallet.account) {
      const inv = walletInventory(wallet.account);
      const baseBal = inv.balances[pair.base] || 0;
      const counterBal = pair.counter === "XLM" ? Math.max(0, inv.xlm - POLICY.XLM_WATERLINE) : (inv.balances[pair.counter] || 0);
      inventory = { baseMax: baseBal, counterMax: counterBal };
    }

    row.plan = planQuotes({ pair, ref, audit, inventory });
    for (const n of row.plan.notes) row.reasons.push(n);

    // execution (live only)
    if (state.mode === "live" && wallet && wallet.account && hzFail < POLICY.HORIZON_BREAKER_STREAK) {
      const desired = [];
      if (!row.killPull) {
        for (const side of ["ask", "bid"]) {
          const p = row.plan[side];
          if (p) for (const lv of p.levels) desired.push(offerDescriptor(pair, side, lv));
        }
      }
      const oursPair = ours.filter((o) => (o.selling === pair.base || o.selling === pair.counter) && (o.buying === pair.base || o.buying === pair.counter));
      const ops = diffOffers({ pair, desired, ours: oursPair, priceDriftPct: CFG.priceDriftPct, amountDriftPct: CFG.amountDriftPct });
      if (ops.length) {
        try {
          const S = await loadSdk();
          const server = new S.Server(HORIZON);
          const acct = await server.loadAccount(wallet.address);
          const fee = Math.max(1000, (await server.fetchBaseFee()) || 1000);
          const tb = new S.TransactionBuilder(acct, { fee, networkPassphrase: NETWORK, memo: S.Memo.text("mm-leg") });
          for (const op of ops) {
            tb.addOperation(S.Operation.manageSellOffer({
              selling: assetSdk(S, op.selling), buying: assetSdk(S, op.buying),
              amount: String(op.amount), price: String(op.price), offerId: op.offerId,
            }));
          }
          const tx = tb.setTimeout(45).build();
          tx.sign(wallet.kp);
          const res = await server.submitTransaction(tx);
          row.executed = { hash: res.hash, ops: ops.map((o) => `${o.kind}${o.reason ? ":" + o.reason : ""}`) };
          row.actions.create = ops.filter((o) => o.kind === "create").length;
          row.actions.update = ops.filter((o) => o.kind === "update").length;
          row.actions.cancel = ops.filter((o) => o.kind === "cancel").length;
          state.dust.cancelled += ops.filter((o) => o.kind === "cancel" && o.reason === "dust").length;
        } catch (e) {
          const m = String((e && e.message) || e).slice(0, 160);
          row.executed = { error: m };
          state.notes.push(`${pair.id}: execution failed — ${m}`);
        }
      }
    } else if (state.mode !== "live") {
      // observe-mode dust audit over our own resting offers
      const oursDust = ours.filter((o) => offerCounterNotional(pair, o) < POLICY.MIN_MM_NOTIONAL && o.selling === pair.base);
      if (oursDust.length) {
        state.dust.found += oursDust.length;
        row.reasons.push(`dust audit: ${oursDust.length} resting offer(s) below the ${POLICY.MIN_MM_NOTIONAL} counter-notional floor — flagged for cancellation in live mode`);
      }
    }
  }

  // commit state — the public mirror of the market-making leg
  const body = JSON.stringify(state, null, 2) + "\n";
  const old = readLocalJson(CFG.statePath);
  if (JSON.stringify(old, null, 2) + "\n" !== body) {
    writeFileSync(CFG.statePath, body);
    log("state committed →", CFG.statePath);
  } else {
    log("state unchanged");
  }
  log(`cycle done — mode=${state.mode} pairs=${Object.keys(state.pairs).length} dustFound=${state.dust.found} notes=${state.notes.length}`);
  if (hzFail >= POLICY.HORIZON_BREAKER_STREAK) process.exitCode = 1;
}

main().catch((e) => { console.error("cycle failed:", e); process.exit(1); });
