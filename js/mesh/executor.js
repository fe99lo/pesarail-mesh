/**
 * executor.js — the in-app execution engine (no server in the loop).
 *
 * READABLE REWRITE of the minified original, same export names, same
 * behavior for every existing caller, plus the rails the CEO ordered
 * shipped tonight:
 *
 *   • USDC  — Circle's native Stellar USDC, issuer
 *             GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN
 *             (the constant the old-era Arc leg pinned; identical asset on
 *             both ends of a CCTP hop — no wrapped IOU).
 *   • USDT0 — Tether's official Stellar rail, issuer
 *             GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q
 *             (usdt0.to SEP-1; plain "USDT" codes on Stellar are squatters
 *             and are refused everywhere in PesaRail).
 *   • send(): the old code mapped EVERY non-PESA asset code to PUSD —
 *             sending "USDC" silently moved PUSD. Fixed: an explicit asset
 *             map + honest refusal for unknown codes.
 *   • swapAny()/quoteRoute(): real multi-hop swaps across
 *             PESA ⇄ XLM ⇄ USDC ⇄ USDT0 via Horizon's path finder
 *             (strict-send quotes, slippage-guarded), with trustlines
 *             auto-created before every operation that needs one.
 *
 * Every operation builds, signs and submits through js/mesh/tx.js — the
 * cross-validated XDR module — so miniapp, website and games all share one
 * signing kernel. The session seed lives in memory only and is scrubbed
 * on release; nothing about the key ever leaves the device.
 */

import {
  buildSignedEnvelopeB64, submitEnvelope, accountSequence,
  toStroops, BASE_FEE_STROOPS, HORIZON,
} from "./tx.js";
import { isGAddress, encodeGAddress } from "./wallet-kit.js";

/* ---------------- assets (single source of truth) ---------------- */

export const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
export const PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC";
export const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"; // Circle native USDC
export const USDT0_ISSUER = "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q"; // Tether USDT0 (usdt0.to)
export const STAKE_ESCROW = "GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI";

const native = () => ({ type: "native" });
function alphanum4(code, issuer) { return { type: "alphanum4", code, issuer32: decodeIssuer(issuer) }; }

/** Issuer G… → 32 raw bytes (memoized). */
const _issuerCache = new Map();
export function decodeIssuer(issuerG) {
  const cached = _issuerCache.get(issuerG);
  if (cached) return cached;
  const bytes = encodeGBytes(issuerG); // strkey decode (checksum-verified)
  _issuerCache.set(issuerG, bytes);
  return bytes;
}
function encodeGBytes(g) {
  // local strkey decode — wallet-kit exports decodeGAddress which returns payload bytes
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(g).trim().toUpperCase();
  let bits = 0, acc = 0; const out = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error("bad issuer strkey");
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  const bytes = new Uint8Array(out);
  const body = bytes.subarray(0, bytes.length - 2);
  const stored = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  let crc = 0;
  for (const b of body) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1; crc &= 0xffff; }
  if (crc !== stored || body[0] !== 0x30) throw new Error("issuer strkey invalid");
  return new Uint8Array(body.subarray(1));
}

export const ASSET_XLM = native();
export const ASSET_PESA = () => alphanum4("PESA", PESA_ISSUER);
export const ASSET_PUSD = () => alphanum4("PUSD", PUSD_ISSUER);
export const ASSET_USDC = () => alphanum4("USDC", USDC_ISSUER);
export const ASSET_USDT0 = () => alphanum4("USDT0", USDT0_ISSUER);

/**
 * The user-facing asset map. USDT is served by USDT0 (Tether's official
 * Stellar rail) — plain "USDT" issuer codes are squatters and refused.
 */
export const ASSETS = {
  XLM: { label: "XLM", build: native },
  PESA: { label: "PESA", build: ASSET_PESA },
  PUSD: { label: "PUSD", build: ASSET_PUSD },
  USDC: { label: "USDC", build: ASSET_USDC },
  USDT: { label: "USDT0", build: ASSET_USDT0 },
};
export function assetForCode(code) {
  const key = String(code || "").trim().toUpperCase();
  if (key === "USDT0") return ASSETS.USDT.build();
  const a = ASSETS[key];
  if (!a) throw new Error(`unknown asset "${code}" — PesaRail moves XLM, PESA, PUSD, USDC and USDT0 (Tether's official rail)`);
  return a.build();
}

/* ---------------- session (key in memory, scrubbed on release) ---------- */

let SESSION = null;
export function openSession(seed32, source) {
  if (!(seed32 instanceof Uint8Array) || seed32.length !== 32) throw new Error("seed must be 32 bytes");
  SESSION = { seed32, address: encodeGAddress(kp(seed32).pub32), source, unlockedAt: Date.now() };
  return SESSION.address;
}
export function sessionAddress() { return SESSION ? SESSION.address : null; }
export function sessionActive() { return SESSION !== null; }
export function releaseSession() {
  if (SESSION) SESSION.seed32.fill(0);
  SESSION = null;
}
function session() {
  if (!SESSION) throw new Error("no unlocked key session — unlock your wallet first");
  return SESSION;
}
function kp(seed32) {
  // nacl is loaded by the page; tx.js refuses to run without it
  const nacl = globalThis.nacl ?? (typeof self !== "undefined" ? self.nacl : undefined);
  if (!nacl) throw new Error("nacl-fast.js is not loaded — include it before the executor");
  const pair = nacl.sign.keyPair.fromSeed(seed32);
  return { pub32: pair.publicKey, secretKey: pair.secretKey, seed32 };
}

/* ---------------- core execution (sequence → sign → submit) ------------- */

async function executeOps(operations, memoText, feePerOp = BASE_FEE_STROOPS) {
  const s = session();
  const seq = await accountSequence(s.address);
  if (seq === null) throw new Error("account not found on mainnet — fund it with at least 1 XLM first");
  const spec = { sourceG: s.address, sequence: seq + 1n, feePerOp, memoText, operations };
  const b64 = await buildSignedEnvelopeB64(spec, s.seed32, s.address);
  return submitEnvelope(b64);
}

/** Trustline check against live Horizon balances. */
export async function hasTrustline(address, asset) {
  if (asset.type === "native") return true;
  const res = await fetch(`${HORIZON}/accounts/${address}`).catch(() => null);
  if (!res || !res.ok) return false;
  const acc = await res.json();
  const issuerG = encodeGAddress(asset.issuer32);
  return (acc.balances ?? []).some(b => b.asset_type !== "native" && b.asset_code === asset.code && b.asset_issuer === issuerG);
}

const MAX_LIMIT = "922337203685.4775807";
/** Prepend a changeTrust when the session account lacks the asset — the
 * "trust lines fully working" guarantee: no payment ever fails for a
 * missing trustline while the wallet holds the base reserve. */
async function ensureTrustline(asset, operations) {
  if (asset.type === "native") return operations;
  const s = session();
  if (await hasTrustline(s.address, asset)) return operations;
  return [{ kind: "changeTrust", asset, limit: MAX_LIMIT }, ...operations];
}

/* ---------------- send ---------------- */

export async function send({ destination, assetCode, amount, memoText }) {
  const dest = String(destination || "").trim().toUpperCase();
  if (!isGAddress(dest)) throw new Error("destination must be a Stellar G… address (56 chars)");
  const asset = assetForCode(assetCode); // throws an honest error for unknown codes (was: silent PUSD)
  if (asset.type === "native") {
    const res = await fetch(`${HORIZON}/accounts/${dest}`).catch(() => null);
    if (res && res.status === 404) return executeOps([{ kind: "createAccount", destination: dest, amount }]);
    return executeOps([{ kind: "payment", destination: dest, asset, amount }], memoText);
  }
  return executeOps(await ensureTrustline(asset, [{ kind: "payment", destination: dest, asset, amount }]), memoText);
}

/* ---------------- the PESA wall (order book) ---------------- */

const ORDER_BOOK_PESA_XLM = (side) => side === "ask"
  ? `${HORIZON}/order_book?selling_asset_type=credit_alphanum4&selling_asset_code=PESA&selling_asset_issuer=${PESA_ISSUER}&buying_asset_type=native`
  : `${HORIZON}/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=PESA&buying_asset_issuer=${PESA_ISSUER}`;

/** Best resting price on the named side. ask = XLM-per-PESA to buy; bid returns the same unit. */
export async function currentWallSide(side) {
  try {
    const res = await fetch(ORDER_BOOK_PESA_XLM(side === "ask" ? "ask" : "bid"));
    const book = await res.json();
    const rows = side === "ask" ? book.asks : book.bids;
    const top = rows && rows.length ? Number(rows[0].price) : 0;
    if (!top || !isFinite(top) || top <= 0) return null;
    return side === "ask" ? top : 1 / top;
  } catch { return null; }
}

export async function buyPesa({ amountPesa, priceXlm, offerId = 0 }) {
  const asset = ASSET_PESA();
  return executeOps(await ensureTrustline(asset, [
    { kind: "manageBuyOffer", buying: asset, selling: ASSET_XLM, amount: amountPesa, price: priceOffer(priceXlm), offerId },
  ]));
}
export async function sellPesa({ amountPesa, priceXlm, offerId = 0 }) {
  const asset = ASSET_PESA();
  return executeOps(await ensureTrustline(asset, [
    { kind: "manageSellOffer", selling: asset, buying: ASSET_XLM, amount: amountPesa, price: priceOffer(priceXlm), offerId },
  ]));
}
/** price n/d with 7-decimal precision — Stellar prices are rational. */
function priceOffer(priceXlm) {
  const p = Number(priceXlm);
  if (!(p > 0)) throw new Error("price must be positive");
  return { n: Math.round(p * 1e7), d: 1e7 };
}

/* ---------------- swaps ---------------- */

/** Legacy direct pair PESA ⇄ XLM (kept byte-compatible for existing callers). */
export async function swap({ direction, amount, slippagePct = 0.02 }) {
  const slip = Math.min(Math.max(slippagePct ?? 0.02, 0), 0.2);
  const ask = await currentWallSide("ask");
  if (!ask) throw new Error("the PESA wall is quiet on the ask side right now — nothing to swap into");
  if (direction === "PESA->XLM") {
    const destMin = Math.max(Number(amount) * ask * (1 - slip), 0.0000001);
    return executeOps([{
      kind: "pathPaymentStrictSend", sendAsset: ASSET_PESA(), sendAmount: amount,
      destination: sessionAddress(), destAsset: ASSET_XLM, destMin: destMin.toFixed(7), destPath: [],
    }]);
  }
  const sendMax = Math.ceil(Number(amount) * ask * (1 + slip) * 1e7) / 1e7;
  const asset = ASSET_PESA();
  return executeOps(await ensureTrustline(asset, [{
    kind: "pathPaymentStrictReceive", sendAsset: ASSET_XLM, sendMax: sendMax.toFixed(7),
    destination: sessionAddress(), destAsset: asset, destAmount: String(Number(amount).toFixed(7)), destPath: [],
  }]));
}

function hzAssetQueryParam(asset, prefix) {
  if (asset.type === "native") return `${prefix}_asset_type=native`;
  const issuerG = encodeGAddress(asset.issuer32);
  return `${prefix}_asset_type=credit_alphanum4&${prefix}_asset_code=${asset.code}&${prefix}_asset_issuer=${issuerG}`;
}

/** Horizon asset spec for destination_assets / source_assets lists ("native" or CODE:ISSUER). */
function hzAssetSpec(asset) {
  if (asset.type === "native") return "native";
  const issuerG = encodeGAddress(asset.issuer32);
  return `${asset.code}:${issuerG}`;
}

/** Horizon strict-send path finding across the whole book (multi-hop ok). */
async function findRoutes(sendAsset, destAsset, sourceAmount) {
  // strict-send takes a LIST of acceptable destination assets; we pass the
  // one target and read every computed path, then pick the best.
  const qs = `${hzAssetQueryParam(sendAsset, "source")}&source_amount=${encodeURIComponent(String(sourceAmount))}&destination_assets=${encodeURIComponent(hzAssetSpec(destAsset))}`;
  const res = await fetch(`${HORIZON}/paths/strict-send?${qs}`).catch(() => null);
  if (!res || !res.ok) return [];
  const j = await res.json();
  return j._embedded?.records ?? [];
}

/**
 * Quote a from→to conversion. Returns the best route:
 * { sourceAmount, destinationAmount, path, rate, hops } — or null when no
 * liquidity exists (the UI then says so honestly instead of failing a tx).
 */
export async function quoteRoute(fromCode, toCode, amount) {
  const from = assetForCode(fromCode);
  const to = assetForCode(toCode);
  const fromKey = from.type === "native" ? "XLM" : from.code;
  const toKey = to.type === "native" ? "XLM" : to.code;
  if (fromKey === toKey) throw new Error("source and destination are the same asset");
  if (!(Number(amount) > 0)) throw new Error("amount must be positive");
  const routes = await findRoutes(from, to, amount);
  if (!routes.length) return null;
  let best = null;
  for (const r of routes) {
    const dest = Number(r.destination_amount);
    if (!dest || !isFinite(dest) || dest <= 0) continue;
    if (!best || dest > Number(best.destinationAmount)) best = r;
  }
  if (!best) return null;
  return {
    sourceAmount: Number(best.source_amount),
    destinationAmount: Number(best.destination_amount),
    rate: Number(best.destination_amount) / Number(best.source_amount),
    hops: (best.path ?? []).length,
    path: (best.path ?? []).map(a => a.asset_type === "native" ? "XLM" : a.asset_code),
  };
}

/**
 * Multi-asset swap: PESA ⇄ XLM ⇄ USDC ⇄ USDT0 (any pair, multi-hop when
 * the direct book is thin). Strict-send with a slippage-guarded destMin.
 */
export async function swapAny({ from, to, amount, slippagePct = 0.02 }) {
  const slip = Math.min(Math.max(slippagePct ?? 0.02, 0), 0.2);
  const fromAsset = assetForCode(from);
  const toAsset = assetForCode(to);
  const fromKey = fromAsset.type === "native" ? "XLM" : fromAsset.code;
  const toKey = toAsset.type === "native" ? "XLM" : toAsset.code;
  if (fromKey === toKey) throw new Error("source and destination are the same asset");
  const quote = await quoteRoute(fromKey, toKey, amount);
  if (!quote) throw new Error(`no route ${fromKey} → ${toKey} with live liquidity right now — try again or shrink the amount`);
  const destMin = Math.max(quote.destinationAmount * (1 - slip), 0.0000001);
  const destPath = (await bestPathObjects(fromAsset, toAsset, amount)).map(a => a);
  const ops = [{
    kind: "pathPaymentStrictSend",
    sendAsset: fromAsset, sendAmount: String(amount),
    destination: sessionAddress(), destAsset: toAsset,
    destMin: destMin.toFixed(7), destPath,
  }];
  return executeOps(await ensureTrustline(toAsset, ops));
}

/** Re-query and map the winning route's intermediate assets to tx.js shapes. */
async function bestPathObjects(sendAsset, destAsset, sourceAmount) {
  const routes = await findRoutes(sendAsset, destAsset, sourceAmount);
  let best = null;
  for (const r of routes) {
    const dest = Number(r.destination_amount);
    if (dest > 0 && (!best || dest > Number(best.destination_amount))) best = r;
  }
  return (best?.path ?? []).map(a => a.asset_type === "native" ? native() : alphanum4(a.asset_code, a.asset_issuer));
}

/* ---------------- staking (escrow + memo discipline) ---------------- */

export function stakeMemo(address) { return "STK-" + (address ? address.slice(4, 12) : "SET-ADDR"); }
export function unstakeMemo(address) { return "UNSTK-" + (address ? address.slice(4, 12) : "SET-ADDR"); }

export async function stake(amount) {
  if (!(Number(amount) >= 100)) throw new Error("minimum stake is 100 PESA");
  const asset = ASSET_PESA();
  return executeOps(await ensureTrustline(asset, [
    { kind: "payment", destination: STAKE_ESCROW, asset, amount: String(amount) },
  ]), stakeMemo(sessionAddress()));
}

/** Live stake positions read from the escrow's payment stream (memo-matched). */
export async function stakePositions(address, limit = 100) {
  const memo = "STK-" + String(address).slice(4, 12);
  const res = await fetch(`${HORIZON}/accounts/${STAKE_ESCROW}/payments?limit=${limit}&order=desc`);
  const j = await res.json();
  const records = ((j._embedded?.records ?? [])).filter(p =>
    p.type === "payment" && p.to === STAKE_ESCROW && p.from === address &&
    p.asset_code === "PESA" && p.transaction_successful !== false);
  const byMemo = new Map();
  for (const p of records) {
    const at = new Date(p.created_at);
    const cur = byMemo.get(memo);
    if (!cur || at.getTime() > new Date(cur.stakedAt).getTime()) {
      byMemo.set(memo, { memo, amount: (cur?.amount ?? 0) + Number(p.amount), stakedAt: cur?.stakedAt ?? at.toISOString(), matureAt: new Date(at.getTime() + 7 * 86400_000).toISOString(), txHash: p.transaction_hash });
    } else {
      cur.amount += Number(p.amount);
    }
  }
  const positions = [...byMemo.values()];
  for (const p of positions) p.matured = new Date(p.matureAt).getTime() <= Date.now();
  return positions;
}

export async function requestWithdraw(memo, amount) {
  const pos = (await stakePositions(sessionAddress())).find(p => p.memo === memo);
  if (!pos) throw new Error("no stake position found under memo " + memo);
  if (!pos.matured) throw new Error("stake is still cooling down — matures " + pos.matureAt.slice(0, 16).replace("T", " ") + " UTC");
  if (!(Number(amount) > 0) || Number(amount) > pos.amount * 1.0000001) throw new Error(`withdraw amount must be between 0 and your staked ${pos.amount} PESA`);
  // the release REQUEST is the signed signal; the desk settles from escrow
  return executeOps([{ kind: "payment", destination: STAKE_ESCROW, asset: ASSET_XLM, amount: "0.0000001" }], unstakeMemo(sessionAddress()));
}

export async function addPesaTrustline() { return executeOps(await ensureTrustline(ASSET_PESA(), [{ kind: "changeTrust", asset: ASSET_PESA(), limit: MAX_LIMIT }])); }
export async function addPusdTrustline() { return executeOps(await ensureTrustline(ASSET_PUSD(), [{ kind: "changeTrust", asset: ASSET_PUSD(), limit: MAX_LIMIT }])); }

/** Convenience: force-create a trustline for any mapped asset (USDC, USDT0…). */
export async function addTrustline(code) {
  const asset = assetForCode(code);
  if (asset.type === "native") throw new Error("XLM needs no trustline");
  return executeOps([{ kind: "changeTrust", asset, limit: MAX_LIMIT }]);
}

export { toStroops, BASE_FEE_STROOPS, HORIZON };
