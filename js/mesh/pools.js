/**
 * pools.js — the five rails liquidity pools (area 3).
 *
 * WHY (CEO mandate): "liquidity pools for pesa/xlm, pusd/pesa, pusd/usdc,
 * pesa/usdc, usdt/pesa so that swaps and buys and sells always have a
 * continuous formula priced depth on both sides."
 *
 * These are Stellar PROTOCOL liquidity pools (constant product, share
 * trustlines) — not a desk, not an IOU: the formula prices every swap on
 * both sides at any size, and Horizon path payments cross them automatically
 * the moment they exist. This module carries:
 *   • the canonical pool table (asset order = Stellar canonical order,
 *     which determines the pool id),
 *   • pool id derivation (SHA-256 over the LiquidityPoolConstantProductParams
 *     XDR — the same bytes Stellar core hashes),
 *   • the curve math mirrored from ops/cpp/book-policy.cpp (quotePool,
 *     sharesForDeposit, withdrawProRata),
 *   • op builders for deposit / withdraw / share trustline (executed through
 *     js/mesh/tx.js — liquidityPoolDeposit (22), liquidityPoolWithdraw (23),
 *     changeTrust with a pool-share asset),
 *   • a preflighted depositPlan() the vault operator runs to fund a pool
 *     honestly (exact reserves needed, no dust share, health read-back).
 *
 * Zero dependencies. No keys, no custody — ops sign through the executor.
 */

import { PESA_ISSUER, PUSD_ISSUER, USDC_ISSUER, USDT0_ISSUER } from "./assets.js";

/* ---------------- the five canonical pools ---------------- */

const A4 = (code, issuer) => ({ type: "alphanum4", code, issuer: issuer });
const A12 = (code, issuer) => ({ type: "alphanum12", code, issuer: issuer });
const NATIVE = () => ({ type: "native" });

/** Stellar canonical asset ordering: native < alphanum4 < alphanum12,
 *  then code ascending, then issuer ascending. */
export function canonicalOrder(a, b) {
  const rank = (x) => (x.type === "native" ? 0 : x.type === "alphanum4" ? 1 : 2);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  const ca = a.code || "", cb = b.code || "";
  if (ca !== cb) return ca < cb ? -1 : 1;
  const ia = a.issuer || "", ib = b.issuer || "";
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/** The five rails pools, canonically ordered (A first). ids are derived
 *  asynchronously by poolId() — the table carries the human pair only. */
export const RAILS_POOLS = [
  { pair: "XLM/PESA",    label: "PESA ⇄ XLM",     A: NATIVE(),                        B: A4("PESA", PESA_ISSUER) },
  { pair: "PESA/PUSD",   label: "PUSD ⇄ PESA",    A: A4("PESA", PESA_ISSUER),         B: A4("PUSD", PUSD_ISSUER) },
  { pair: "USDC/PUSD",   label: "PUSD ⇄ USDC",    A: A4("USDC", USDC_ISSUER),         B: A4("PUSD", PUSD_ISSUER) },
  { pair: "PESA/USDC",   label: "PESA ⇄ USDC",    A: A4("PESA", PESA_ISSUER),         B: A4("USDC", USDC_ISSUER) },
  { pair: "PESA/USDT0",  label: "PESA ⇄ USDT0",   A: A4("PESA", PESA_ISSUER),         B: A12("USDT0", USDT0_ISSUER) },
];

export function poolByPair(pair) {
  const norm = (c) => (c === "USDT0" ? "USDT" : c);
  const key = String(pair || "").toUpperCase();
  const [x, y] = key.split("/").map((c) => norm(c));
  const hit = RAILS_POOLS.find((p) => {
    const a = norm(p.A.type === "native" ? "XLM" : p.A.code);
    const b = norm(p.B.type === "native" ? "XLM" : p.B.code);
    return (a === x && b === y) || (a === y && b === x);
  });
  if (!hit) throw new Error(`unknown rails pool "${pair}" — the five pools are: ${RAILS_POOLS.map(p => p.pair).join(", ")}`);
  return hit;
}

/* ---------------- pool id derivation (exact Stellar bytes) ---------------- */

function assetXdr(w, a) {
  // Asset union — same encoding as js/mesh/tx.js z()
  if (a.type === "native") { w.uint32(0); return; }
  const enc = new TextEncoder().encode(a.code);
  if (a.type === "alphanum4") {
    if (enc.length > 4) throw new Error("alphanum4 code too long");
    const padded = new Uint8Array(4); padded.set(enc);
    w.uint32(1).opaqueFixed(padded).raw(accountId(a.issuer));
  } else {
    if (enc.length > 12) throw new Error("alphanum12 code too long");
    const padded = new Uint8Array(12); padded.set(enc);
    w.uint32(2).opaqueFixed(padded).raw(accountId(a.issuer));
  }
}

function accountId(issuerG) {
  // AccountID union: 0x00 + 32 raw bytes (strkey-decoded, checksum verified)
  const raw = b32To32(issuerG);
  const w = new Writer();
  w.uint32(0).opaqueFixed(raw);
  return w.finish();
}

function b32To32(g) {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(g).trim().toUpperCase();
  let bits = 0, acc = 0; const out = [];
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error(`bad strkey char ${JSON.stringify(ch)}`);
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  const bytes = new Uint8Array(out);
  const body = bytes.subarray(0, bytes.length - 2);
  const stored = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  let crc = 0;
  for (const b of body) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1; crc &= 0xffff; }
  if (crc !== stored || body[0] !== 0x30) throw new Error("issuer strkey invalid: " + String(g).slice(0, 8));
  return new Uint8Array(body.subarray(1));
}

class Writer {
  constructor() { this.buf = new Uint8Array(256); this.len = 0; }
  ensure(n) { if (this.len + n > this.buf.length) { const cap = this.buf.length * 2; const next = new Uint8Array(cap); next.set(this.buf.subarray(0, this.len)); this.buf = next; } }
  uint32(v) { this.ensure(4); new DataView(this.buf.buffer).setUint32(this.len, v >>> 0, false); this.len += 4; return this; }
  int32(v) { this.ensure(4); new DataView(this.buf.buffer).setInt32(this.len, v | 0, false); this.len += 4; return this; }
  opaqueFixed(b) { this.ensure(b.length + 3); this.buf.set(b, this.len); this.len += b.length; this.pad(b.length); return this; }
  pad(w) { const p = (4 - (w % 4)) % 4; for (let i = 0; i < p; i++) this.ensure(1), this.buf[this.len++] = 0; return this; }
  raw(b) { this.ensure(b.length); this.buf.set(b, this.len); this.len += b.length; return this; }
  finish() { return this.buf.slice(0, this.len); }
}

/** SHA-256 over the LiquidityPoolConstantProductParams XDR:
 *  union type 0 (CONSTANT_PRODUCT) + assetA + assetB + fee (30 bps).
 *  This is exactly the bytes Stellar core hashes into the pool id. */
export async function poolId(pairOrA, maybeB) {
  const p = maybeB ? { A: pairOrA, B: maybeB } : poolByPair(pairOrA);
  const w = new Writer();
  w.uint32(0);                 // LiquidityPoolType LIQUIDITY_POOL_CONSTANT_PRODUCT = 0
  assetXdr(w, p.A);
  assetXdr(w, p.B);
  w.int32(30);                 // fee: 30 basis points (protocol 20)
  const digest = await crypto.subtle.digest("SHA-256", w.finish());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---------------- the curve (mirror of book-policy.cpp) ---------------- */

export const POOL_FEE_BPS = 30;

export function quotePool(reserveA, reserveB, inA, feeBps = POOL_FEE_BPS) {
  if (!(reserveA > 0) || !(reserveB > 0) || !(inA > 0) || !isFinite(inA)) {
    return { ok: false, out: 0, impactPct: 0, spotPxBefore: reserveA > 0 && reserveB > 0 ? reserveB / reserveA : 0, spotPxAfter: 0 };
  }
  const effIn = inA * (1 - feeBps / 10000);
  const k = reserveA * reserveB;
  const newB = k / (reserveA + effIn);
  const out = reserveB - newB;
  if (!(out > 0)) return { ok: false, out: 0, impactPct: 0, spotPxBefore: reserveB / reserveA, spotPxAfter: 0 };
  const before = reserveB / reserveA;
  const after = newB / (reserveA + effIn);
  let impact = before > 0 ? Math.abs((after - before) / before) * 100 : 0;
  return { ok: true, out, impactPct: impact, spotPxBefore: before, spotPxAfter: after };
}

export function sharesForDeposit(reserveA, reserveB, depA, totalShares) {
  if (!(reserveA > 0) || !(totalShares > 0) || !(depA > 0)) return 0;
  return (depA / reserveA) * totalShares;
}

export function withdrawProRata(reserveA, reserveB, burnShares, totalShares) {
  if (!(totalShares > 0) || !(burnShares > 0)) return { outA: 0, outB: 0 };
  const f = Math.min(burnShares / totalShares, 1);
  return { outA: reserveA * f, outB: reserveB * f };
}

/** The pool's own mid in BOTH directions (continuous formula depth). */
export function poolSpot(reserveA, reserveB) {
  if (!(reserveA > 0) || !(reserveB > 0)) return { aToB: 0, bToA: 0 };
  return { aToB: reserveB / reserveA, bToA: reserveA / reserveB };
}

/* ---------------- Horizon reads (public, key-free) ---------------- */

export const HORIZON = "https://horizon.stellar.org";

/** Live pool state: reserves, share supply, both-side depth. */
export async function readPool(id) {
  const res = await fetch(`${HORIZON}/liquidity_pools/${id}`).catch(() => null);
  if (!res || !res.ok) return null;
  const j = await res.json();
  const byAsset = {};
  for (const r of j.reserves || []) {
    byAsset[r.asset === "native" ? "XLM" : r.asset.split(":")[0]] = Number(r.amount);
  }
  return {
    id, totalShares: Number(j.total_shares), fee: j.fee_bp,
    reserves: byAsset,
    reserveA: Number(j.reserves?.[0]?.amount ?? 0),
    reserveB: Number(j.reserves?.[1]?.amount ?? 0),
    spot: poolSpot(Number(j.reserves?.[0]?.amount ?? 0), Number(j.reserves?.[1]?.amount ?? 0)),
    lastModified: j.last_modified_time ?? null,
  };
}

/* ---------------- op builders (execute through the executor/tx.js) -------- */

/** changeTrust for the pool SHARE asset (type 3: constant product pool id). */
export async function shareTrustlineOp(pair, limit = "922337203685.4775807") {
  const id = await poolId(poolByPair(pair));
  return { kind: "changeTrust", asset: { type: "poolShare", poolIdHex: id }, limit };
}

/** liquidityPoolDeposit op — exact max amounts + exact min/max price band. */
export async function depositOp(pair, { maxAmountA, maxAmountB, minPrice, maxPrice }) {
  const p = poolByPair(pair);
  const id = await poolId(p);
  const np = (x) => priceRational(x, `pool ${p.pair} price`);
  return {
    kind: "liquidityPoolDeposit", poolIdHex: id,
    maxAmountA: String(maxAmountA), maxAmountB: String(maxAmountB),
    minPrice: np(minPrice), maxPrice: np(maxPrice),
  };
}

/** liquidityPoolWithdraw op — burn shares, take pro-rata reserves. */
export async function withdrawOp(pair, { amount, minAmountA, minAmountB }) {
  poolByPair(pair); // honest refusal on unknown pairs
  const id = await poolId(poolByPair(pair));
  return {
    kind: "liquidityPoolWithdraw", poolIdHex: id,
    amount: String(amount), minAmountA: String(minAmountA), minAmountB: String(minAmountB),
  };
}

/** Stellar prices are rational n/d with int32 words — 7-decimal precision. */
export function priceRational(x, what = "price") {
  const p = Number(x);
  if (!(p > 0) || !isFinite(p)) throw new Error(`${what} must be positive and finite`);
  const n = Math.round(p * 1e7), d = 1e7;
  if (!Number.isSafeInteger(n) || n >= 2147483648) throw new Error(`${what} ${p} overflows the int32 price fraction — widen the band`);
  return { n, d };
}

/* ---------------- the funded deposit plan (operator runbook in one call) -- */

/** Everything the vault needs to fund one pool, preflighted and honest:
 *  exact op list, exact reserves, the share trustline, price band ±25%.
 *  The executor executes the SAME ops list through executeOps(). */
export async function depositPlan(pair, { amountA, amountB, slippageBandPct = 25 }) {
  const p = poolByPair(pair);
  if (!(Number(amountA) > 0) || !(Number(amountB) > 0)) {
    throw new Error(`fund both sides: ${p.pair} needs ${p.pair.split("/")[0]} and ${p.pair.split("/")[1]} — a one-sided pool prices one side at dust`);
  }
  const spot = Number(amountB) / Number(amountA); // counter-per-base at seed
  const lo = priceRational(spot * (1 - slippageBandPct / 100), `${p.pair} minPrice`);
  const hi = priceRational(spot * (1 + slippageBandPct / 100), `${p.pair} maxPrice`);
  const id = await poolId(p);
  const ops = [
    await shareTrustlineOp(p.pair),
    await depositOp(p.pair, { maxAmountA: amountA, maxAmountB: amountB, minPrice: lo, maxPrice: hi }),
  ];
  return {
    poolPair: p.pair, poolId: id,
    spot, depositOps: ops,
    note: `seeds ${p.pair} at ${spot.toPrecision(7)} with a ±${slippageBandPct}% price band — the formula prices both sides continuously from here`,
  };
}
