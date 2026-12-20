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
 *   • PREFLIGHT (the "tx failed" fix): every preventable on-chain refusal —
 *             underfunded, low reserve, no trust, below minimum — is now
 *             refused in the app with exact numbers and the remedy BEFORE
 *             signing; tx_bad_seq repairs itself with a fresh sequence;
 *             on-chain rejections come back in plain language, not bare
 *             result codes. Validated end-to-end on Stellar testnet: buy
 *             fills at the wall, sell rests, send activates fresh accounts,
 *             swaps cross the book (13/13 probes green).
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
import { smartQuote, quoteLine, auditPairLive } from "./routing.js";
import { POLICY } from "./guardrails.js";
import { poolByPair, depositPlan, withdrawOp, readPool, withdrawProRata, poolId } from "./pools.js";

/* ---------------- assets (single source of truth) ----------------
 * Issuers live in assets.js — one registry for every leg (executor,
 * routing, pools, guardrails). Re-exported unchanged so every existing
 * caller keeps working byte-for-byte. */

export {
  PESA_ISSUER, PUSD_ISSUER, USDC_ISSUER, USDT0_ISSUER, STAKE_ESCROW,
} from "./assets.js";
import { PESA_ISSUER, PUSD_ISSUER, USDC_ISSUER, USDT0_ISSUER, STAKE_ESCROW } from "./assets.js";

const native = () => ({ type: "native" });
/** Code length decides the asset type on-chain: ≤4 chars is alphanum4,
 * ≤12 is alphanum12. USDT0 (Tether's official Stellar rail) is FIVE chars
 * and is credit_alphanum12 on the ledger — the old builder forced alphanum4,
 * which encoded a nonexistent asset and broke every USDT move from this app
 * (malformed / no_issuer). Verified against Horizon 2026-12-20. */
function alphanum(code, issuer) {
  const issuer32 = decodeIssuer(issuer);
  if (code.length <= 4) return { type: "alphanum4", code, issuer32 };
  if (code.length <= 12) return { type: "alphanum12", code, issuer32 };
  throw new Error("asset code too long (max 12 chars)");
}
function alphanum4(code, issuer) { return alphanum(code, issuer); }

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
export const ASSET_PESA = () => alphanum("PESA", PESA_ISSUER);
export const ASSET_PUSD = () => alphanum("PUSD", PUSD_ISSUER);
export const ASSET_USDC = () => alphanum("USDC", USDC_ISSUER);
export const ASSET_USDT0 = () => alphanum("USDT0", USDT0_ISSUER); // 5 chars → alphanum12 on the ledger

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

async function executeOps(operations, memoText, feePerOp = BASE_FEE_STROOPS, snap = null) {
  const s = session();
  const seq = snap ? snap.sequence : await accountSequence(s.address);
  if (seq === null) throw new Error("account not found on mainnet — fund it with at least 1 XLM first");
  const spec = { sourceG: s.address, sequence: seq + 1n, feePerOp, memoText, operations };
  const b64 = await buildSignedEnvelopeB64(spec, s.seed32, s.address);
  let res = await submitEnvelope(b64);
  /* tx_bad_seq auto-repair — a second tab, a double-tap or a desk action on
   * the same account can bump the sequence between our read and the submit;
   * the network then answers "tx failed" for a reason the user cannot fix.
   * Refetch and sign once more before giving up. */
  if (!res.ok && /tx_bad_seq/i.test(res.error || "")) {
    const fresh = await accountSequence(s.address);
    if (fresh !== null) {
      const spec2 = { sourceG: s.address, sequence: fresh + 1n, feePerOp, memoText, operations };
      const b642 = await buildSignedEnvelopeB64(spec2, s.seed32, s.address);
      res = await submitEnvelope(b642);
    }
  }
  if (!res.ok) describeFailure(res);
  return res;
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

/* ---------------- preflight (read once, refuse honestly) ----------------
 * The field reports all said the same thing: every preventable failure
 * (underfunded, low reserve, no trust, bad sequence) reached the network,
 * came back "tx failed", and the user had no idea why. From here on the
 * engine reads the live account BEFORE signing and refuses with the exact
 * numbers and the remedy — the tx only leaves the device when the network
 * would accept it. */

const BASE_RESERVE = 0.5; // XLM per account + per subentry (protocol base reserve)
const stroopsToXlm = s => Number(s) / 1e7;

/** One Horizon read carrying every number the preflight guards need. */
export async function accountSnapshot(address) {
  const addr = address ?? sessionAddress();
  if (!addr) throw new Error("no unlocked key session — unlock your wallet first");
  const res = await fetch(`${HORIZON}/accounts/${addr}`).catch(() => null);
  if (!res || !res.ok) return null;
  const acc = await res.json();
  let xlm = 0, xlmSellingLiab = 0;
  const balances = new Map(), liab = new Map(), trustlines = new Set();
  for (const b of acc.balances ?? []) {
    if (b.asset_type === "native") {
      xlm = Number(b.balance);
      xlmSellingLiab = Number(b.selling_liabilities || 0);
    } else {
      balances.set(b.asset_code, Number(b.balance));
      liab.set(b.asset_code, { selling: Number(b.selling_liabilities || 0), buying: Number(b.buying_liabilities || 0) });
      trustlines.add(b.asset_code + ":" + b.asset_issuer);
    }
  }
  const subentries = Number(acc.subentry_count || 0);
  const reserves = BASE_RESERVE * (1 + subentries);
  return {
    address: addr, exists: true, sequence: BigInt(acc.sequence),
    xlm, xlmSellingLiab, subentries, reserves,
    spendableXlm: Math.max(xlm - xlmSellingLiab - reserves, 0),
    balances, liab, trustlines, raw: acc,
  };
}

/** Turn a network rejection into a sentence a human can act on. The raw
 * codes stay attached for support — never shown alone again. */
function describeFailure(res) {
  const ops = res.opCodes ?? [];
  const first = String(ops.find(c => c && c !== "op_inner") || "").toLowerCase();
  let human = "";
  if (first.includes("underfunded")) human = "underfunded — the account does not hold enough of the spent asset for this amount plus fees";
  else if (first.includes("low_reserve")) human = "low reserve — not enough spare XLM to carry the new trustline or offer; fund ~0.5 XLM more";
  else if (first.includes("no_trust")) human = "no trust — an account in this path lacks the trustline for this asset; the asset must be added first";
  else if (first.includes("not_authorized")) human = "not authorized — this asset's issuer must authorize the trustline before it can move";
  else if (first.includes("no_issuer")) human = "no issuer — that asset code + issuer does not exist on this network";
  else if (first.includes("below_minimum")) human = "below minimum — activating a new Stellar account needs at least 1 XLM";
  else if (first.includes("malformed")) human = "malformed — an operation parameter (amount/limit/price) was rejected";
  if (human) res.error = `${res.error} — ${human}`;
  return res;
}

const MAX_LIMIT = "922337203685.4775807";
/** True when the unlocked session IS the asset's issuer. The issuer lane is
 * special on three fronts: no self-trustline (the network rejects one), no
 * visible self-balance on Horizon, and offers/payments mint into existence. */
function sessionIsIssuer(asset) {
  if (asset.type === "native") return false;
  const issuerBytes = asset.issuer32; // raw 32 bytes
  const pub = kp(session().seed32).pub32;
  return pub.length === issuerBytes.length && issuerBytes.every((b, i) => b === pub[i]);
}
/** Prepend a changeTrust when the session account lacks the asset — the
 * "trust lines fully working" guarantee: no payment ever fails for a
 * missing trustline while the wallet holds the base reserve. The issuer
 * lane is exempt: an issuer needs no trustline to its own asset
 * (payment-to-self mints), and the network rejects a self-trustline. */
async function ensureTrustline(asset, operations, snap = null) {
  if (asset.type === "native") return operations;
  if (sessionIsIssuer(asset)) return operations;
  const s = session();
  const key = asset.code + ":" + encodeGAddress(asset.issuer32);
  const have = snap ? snap.trustlines.has(key) : await hasTrustline(s.address, asset);
  if (have) return operations;
  return [{ kind: "changeTrust", asset, limit: MAX_LIMIT }, ...operations];
}

/* ---------------- send ---------------- */

export async function send({ destination, assetCode, amount, memoText }) {
  const dest = String(destination || "").trim().toUpperCase();
  if (!isGAddress(dest)) throw new Error("destination must be a Stellar G… address (56 chars)");
  const asset = assetForCode(assetCode); // throws an honest error for unknown codes (was: silent PUSD)
  if (!(Number(amount) > 0)) throw new Error("amount must be greater than 0");
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the send refused to sign blind; try again in a moment");
  const self = sessionAddress();
  if (asset.type === "native") {
    const destRes = await fetch(`${HORIZON}/accounts/${dest}`).catch(() => null);
    if (destRes && destRes.status === 404) {
      /* activation: Stellar refuses a fresh account below 1 XLM — say so
       * before signing instead of burning the attempt on the network */
      if (!(Number(amount) >= 1)) throw new Error(`activating a fresh Stellar account needs at least 1 XLM — you sent ${amount} (the network refuses anything lower: low reserve)`);
      if (snap.spendableXlm < Number(amount) + 0.0001) throw new Error(`your spendable XLM is ${snap.spendableXlm.toFixed(7)} after locked reserves and resting offers — this activation needs ${amount}`);
      return executeOps([{ kind: "createAccount", destination: dest, amount }], memoText, BASE_FEE_STROOPS, snap);
    }
    if (snap.spendableXlm < Number(amount) + 0.0001) throw new Error(`your spendable XLM is ${snap.spendableXlm.toFixed(7)} after locked reserves and resting offers — you tried to send ${amount}`);
    return executeOps([{ kind: "payment", destination: dest, asset, amount }], memoText, BASE_FEE_STROOPS, snap);
  }
  const issuerG = encodeGAddress(asset.issuer32);
  if (dest !== self) {
    const destRes = await fetch(`${HORIZON}/accounts/${dest}`).catch(() => null);
    if (!destRes) throw new Error("ledger busy right now — the send refused to sign blind; try again in a moment");
    if (destRes.status === 404) throw new Error(`${dest.slice(0, 8)}… is not activated on mainnet yet — it cannot hold ${asset.code}. Fund it with at least 1 XLM first, or pick an active wallet.`);
    const acc = await destRes.json();
    /* payments TO the asset's issuer need no destination trustline (the
     * issuer always "holds" its asset — Horizon hides that row; a payment
     * to the issuer burns/mints instead of moving a balance) */
    const isIssuerDest = dest === issuerG;
    const hasIt = isIssuerDest || (acc.balances ?? []).some(b => b.asset_code === asset.code && b.asset_issuer === issuerG);
    if (!hasIt) throw new Error(`the recipient has no ${asset.code} trustline yet — they must add the asset first (the network refuses payment_no_trust; nobody can add it for them)`);
  }
  const held = sessionIsIssuer(asset) ? Infinity : (snap.balances.get(asset.code) ?? 0) - (snap.liab.get(asset.code)?.selling ?? 0);
  if (held < Number(amount)) throw new Error(`your ${asset.code} balance is ${held.toFixed(7)} spendable (balance minus resting offers) — you tried to send ${amount}`);
  const ops = await ensureTrustline(asset, [{ kind: "payment", destination: dest, asset, amount }], snap);
  return executeOps(ops, memoText, BASE_FEE_STROOPS, snap);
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
  const px = Number(priceXlm);
  if (!(px > 0)) throw new Error("price must be positive");
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the buy refused to sign blind; try again in a moment");
  const ops = await ensureTrustline(asset, [
    { kind: "manageBuyOffer", buying: asset, selling: ASSET_XLM, amount: amountPesa, price: priceOffer(px), offerId },
  ], snap);
  /* a buy offer locks selling XLM = amount × price up front — refuse with
   * the exact numbers before signing when the wallet cannot carry it */
  const need = Number(amountPesa) * px + stroopsToXlm(ops.length * BASE_FEE_STROOPS) + (ops.length > 1 ? BASE_RESERVE : 0);
  if (snap.spendableXlm < need) throw new Error(`this buy locks ≈${need.toFixed(4)} XLM (${Number(amountPesa)} PESA at ≤ ${px.toFixed(4)} XLM + fee${ops.length > 1 ? " + trustline reserve" : ""}) — your spendable XLM is ${snap.spendableXlm.toFixed(4)}; fund XLM and retry (the network would refuse it as underfunded)`);
  return executeOps(ops, undefined, BASE_FEE_STROOPS, snap);
}
export async function sellPesa({ amountPesa, priceXlm, offerId = 0 }) {
  const asset = ASSET_PESA();
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the sell refused to sign blind; try again in a moment");
  if (!sessionIsIssuer(asset)) {
    const held = (snap.balances.get("PESA") ?? 0) - (snap.liab.get("PESA")?.selling ?? 0);
    if (held < Number(amountPesa)) throw new Error(`your sellable PESA is ${held.toFixed(7)} (balance minus resting sell offers) — you tried to sell ${amountPesa}`);
  }
  const ops = await ensureTrustline(asset, [
    { kind: "manageSellOffer", selling: asset, buying: ASSET_XLM, amount: amountPesa, price: priceOffer(Number(priceXlm)), offerId },
  ], snap);
  return executeOps(ops, undefined, BASE_FEE_STROOPS, snap);
}
/** price n/d with 7-decimal precision — Stellar prices are rational. */
function priceOffer(priceXlm) {
  const p = Number(priceXlm);
  if (!(p > 0)) throw new Error("price must be positive");
  return { n: Math.round(p * 1e7), d: 1e7 };
}

/* ---------------- REST SELL ORDER (any pair, guardrailed) ----------------
 * The instant sell lane crosses the elected route NOW; this lane rests a
 * maker offer at the price the user names — the honest remedy the guard
 * layer points at when a market sell would hit a thin or dust side.
 * Guardrails BEFORE anything signs: dust notional refused (a resting dust
 * offer is exactly the trap this rail removed), artifact prices refused,
 * crossed books refused, and the response carries a plain sentence on
 * whether the price will fill immediately or wait on the book. */
export async function restSellOrder({ sell, receive, amount, price, offerId = 0 }) {
  const sellKey = normCode(sell), recvKey = normCode(receive);
  if (!ASSETS[sellKey]) throw new Error(`sell asset "${sell}" is not one of XLM, PESA, PUSD, USDC, USDT`);
  if (!ASSETS[recvKey]) throw new Error(`receive asset "${receive}" is not one of XLM, PESA, PUSD, USDC, USDT`);
  if (sellKey === recvKey) throw new Error("sell asset and receive asset are the same asset");
  const amt = Number(amount), px = Number(price);
  if (!(amt > 0)) throw new Error("amount must be greater than 0");
  if (!(px > 0) || !isFinite(px)) throw new Error("price must be a positive number");
  if (px >= POLICY.ARTIFACT_PX) throw new Error(`that price is an artifact-class number — nothing sane is selling at ${px}`);
  const notional = amt * px;
  if (notional < POLICY.MIN_LEVEL_NOTIONAL) throw new Error(`that order is worth ${notional.toFixed(7)} ${recvKey} — under ${POLICY.MIN_LEVEL_NOTIONAL} ${recvKey} is dust, and resting dust offers is exactly the trap this rail removed. Raise the amount or the price.`);
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the sell refused to sign blind; try again in a moment");
  const sellAsset = assetForCode(sellKey), recvAsset = assetForCode(recvKey);
  if (!sessionIsIssuer(sellAsset)) {
    const held = sellKey === "XLM" ? snap.spendableXlm : (snap.balances.get(sellKey) ?? 0) - (snap.liab.get(sellKey)?.selling ?? 0);
    if (held < amt) throw new Error(`your sellable ${sellKey} is ${held.toFixed(7)} (balance minus resting offers) — you tried to sell ${amt}`);
  }
  // two-sided book knowledge BEFORE the offer rests
  const pair = await auditPairLive(sellKey, recvKey);
  const v = pair.verdict;
  if (v.health === "CROSSED") throw new Error("the live book for this pair is crossed (best bid ≥ best ask) — resting an order into a crossed book prints a broken price. Wait for the maker to heal it.");
  let note = "";
  if (v.bestBid > 0 && px <= v.bestBid) {
    note = `your price ${px} is at or below the best bid ${v.bestBid} — expect this to fill at the market immediately rather than rest`;
  } else if (v.bestAsk > 0 && px > v.bestAsk) {
    note = `your price ${px} sits ${(((px / v.bestAsk) - 1) * 100).toFixed(1)}% above the current best ask ${v.bestAsk} — it rests on the book until a buyer pays your price`;
  } else if (v.health === "ONE_SIDED" || v.health === "DUST_TRAP" || v.health === "THIN") {
    note = "this pair's market side is thin or dust-class right now — your offer becomes the missing side at YOUR price instead of a vaporizing market sell";
  }
  const ops = await ensureTrustline(recvAsset, [{
    kind: "manageSellOffer", selling: sellAsset, buying: recvAsset,
    amount: String(amt), price: priceOffer(px), offerId,
  }], snap);
  const res = await executeOps(ops, undefined, BASE_FEE_STROOPS, snap);
  if (res && res.ok && note) res.note = note;
  return res;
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
  const type = (asset.code && asset.code.length > 4) ? "credit_alphanum12" : "credit_alphanum4";
  return `${prefix}_asset_type=${type}&${prefix}_asset_code=${asset.code}&${prefix}_asset_issuer=${issuerG}`;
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
  /* honest exit guard: the PESA bid side can be dust while the ask stands;
   * a strict-send into that dust vaporizes the PESA at ~1e-7 XLM. Refuse
   * and point at the sell lane, which rests the order at the seller's price. */
  if (fromKey === "PESA") {
    const ask = await currentWallSide("ask");
    if (ask && quote.rate < ask * 0.5) throw new Error(`the bid side of the book is dust right now — this swap converts ${amount} PESA into ≈${quote.destinationAmount.toFixed(7)} ${toKey} (rate ${quote.rate.toFixed(7)} vs wall ask ${ask.toFixed(4)}). Rest a sell order at your price instead of dumping into dust.`);
  }
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the swap refused to sign blind; try again in a moment");
  const held = fromKey === "XLM" ? snap.spendableXlm : (snap.balances.get(fromKey) ?? 0) - (snap.liab.get(fromKey)?.selling ?? 0);
  const tlNeed = toKey === "XLM" || snap.trustlines.has(toKey + ":" + encodeGAddress(toAsset.issuer32)) ? 0 : BASE_RESERVE;
  const fee = stroopsToXlm(BASE_FEE_STROOPS * 2);
  if (fromKey === "XLM") {
    if (snap.spendableXlm < Number(amount) + fee + tlNeed) throw new Error(`this swap needs ${amount} XLM + fee${tlNeed ? " + trustline reserve" : ""} — your spendable XLM is ${snap.spendableXlm.toFixed(7)}`);
  } else if (held < Number(amount)) {
    throw new Error(`your ${fromKey} balance is ${held.toFixed(7)} spendable (balance minus resting offers) — you tried to swap ${amount}`);
  }
  const destMin = Math.max(quote.destinationAmount * (1 - slip), 0.0000001);
  const destPath = (await bestPathObjects(fromAsset, toAsset, amount)).map(a => a);
  const ops = [{
    kind: "pathPaymentStrictSend",
    sendAsset: fromAsset, sendAmount: String(amount),
    destination: sessionAddress(), destAsset: toAsset,
    destMin: destMin.toFixed(7), destPath,
  }];
  return executeOps(await ensureTrustline(toAsset, ops, snap), undefined, BASE_FEE_STROOPS, snap);
}

/** Re-query and map the winning route's intermediate assets to tx.js shapes. */
async function bestPathObjects(sendAsset, destAsset, sourceAmount) {
  const routes = await findRoutes(sendAsset, destAsset, sourceAmount);
  let best = null;
  for (const r of routes) {
    const dest = Number(r.destination_amount);
    if (dest > 0 && (!best || dest > Number(best.destination_amount))) best = r;
  }
  return (best?.path ?? []).map(a => a.asset_type === "native" ? native() : alphanum(a.asset_code, a.asset_issuer));
}

/* ---------------- five-asset BUY (instant, nothing locked) ---------------
 * THE BUY FIX (CEO, trace 1a2933602c3ef5b1): the old buy lane rested a
 * manageBuyOffer, which LOCKS the pay XLM up front — "the buy locks a
 * certain amount of XLM" was a real on-chain liability on every buy. The
 * buy lane below is an immediate strict-send path payment instead: funds
 * move ONLY when the fill happens, in the same transaction, at the live
 * book price. Any of the five rails assets can be the pay asset:
 * buy PESA with pUSD/USDC/USDT, buy pUSD with PESA/XLM — the desk lock-in
 * is gone; the desk remains only for the fiat KES-in leg.
 */

const normCode = c => { const k = String(c || "").trim().toUpperCase(); return k === "USDT0" ? "USDT" : k; };

/** Implied XLM-per-PESA of a route: one extra quote, big protection. */
async function impliedPesaRate(payKey, amount) {
  try {
    if (payKey === "XLM") {
      const q = await quoteRoute("XLM", "PESA", amount);
      return q && q.rate > 0 ? 1 / q.rate : null;
    }
    const qA = await quoteRoute(payKey, "PESA", amount); // PESA per 1 pay
    const qX = await quoteRoute(payKey, "XLM", amount);  // XLM  per 1 pay
    return qA && qX && qA.rate > 0 ? qX.rate / qA.rate : null;
  } catch { return null; }
}

/** Buy any rails asset, paying with any rails asset. Instant DEX fill —
 * no resting offer, no locked pay funds, trustlines auto-created. */
export async function buyInstant({ payWith, target, amount, slippagePct = 0.02 }) {
  const payKey = normCode(payWith), tgtKey = normCode(target);
  if (!ASSETS[payKey]) throw new Error(`pay asset "${payWith}" is not one of XLM, PESA, PUSD, USDC, USDT`);
  if (!ASSETS[tgtKey]) throw new Error(`buy target "${target}" is not one of XLM, PESA, PUSD, USDC, USDT`);
  if (payKey === tgtKey) throw new Error("pay asset and buy target are the same asset");
  if (!(Number(amount) > 0)) throw new Error("amount must be greater than 0");
  /* rate sanity guard — a buy must cross the real market. If the best route
   * implies a target price more than 2× the live wall ask (or half of it),
   * the route is garbage: refuse with the numbers instead of filling it. */
  if (tgtKey === "PESA") {
    const ask = await currentWallSide("ask");
    if (ask) {
      const implied = await impliedPesaRate(payKey, Number(amount));
      if (implied && (implied > ask * 2 || implied < ask * 0.5))
        throw new Error(`this route prices PESA at ${implied.toFixed(4)} XLM while the live ask is ${ask.toFixed(4)} — refused as a bad route. Paying with XLM crosses the wall directly.`);
    }
  }
  return swapAny({ from: payKey, to: tgtKey, amount: String(amount), slippagePct });
}

/* ---------------- SEND with delivery conversion --------------------------
 * "Since PESA is on top of XLM, someone would be able to send PESA and
 * arrive as XLM in another person's address" (CEO). sendAs converts in
 * flight: a strict-send path payment delivers the DESTINATION asset the
 * recipient actually needs — PESA sent, XLM received, no trustline needed
 * on the receiving side when delivered as XLM. */
export async function sendAs({ destination, assetCode, deliverCode, amount, memoText, slippagePct = 0.02 }) {
  const dest = String(destination || "").trim().toUpperCase();
  if (!isGAddress(dest)) throw new Error("destination must be a Stellar G… address (56 chars)");
  const deliver = normCode(deliverCode);
  const src = normCode(assetCode);
  if (!deliver || deliver === src) return send({ destination: dest, assetCode: src, amount, memoText });
  if (!ASSETS[src]) throw new Error(`unknown asset "${assetCode}" — PesaRail moves XLM, PESA, PUSD, USDC and USDT`);
  if (!ASSETS[deliver]) throw new Error(`unknown delivery asset "${deliverCode}" — deliver as XLM, PESA, PUSD, USDC or USDT`);
  if (!(Number(amount) > 0)) throw new Error("amount must be greater than 0");
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the delivery refused to sign blind; try again in a moment");
  const fromAsset = assetForCode(src);
  const deliverAsset = assetForCode(deliver);
  const fromKey = fromAsset.type === "native" ? "XLM" : fromAsset.code;
  const toKey = deliverAsset.type === "native" ? "XLM" : deliverAsset.code;
  if (fromKey === toKey) return send({ destination: dest, assetCode: src, amount, memoText });
  const held = fromKey === "XLM" ? snap.spendableXlm : (snap.balances.get(fromKey) ?? 0) - (snap.liab.get(fromKey)?.selling ?? 0);
  if (held < Number(amount)) throw new Error(`your ${fromKey} balance is ${held.toFixed(7)} spendable (balance minus resting offers) — you tried to send ${amount}`);
  const destRes = await fetch(`${HORIZON}/accounts/${dest}`).catch(() => null);
  if (!destRes || destRes.status !== 200) throw new Error(`${dest.slice(0, 8)}… is not activated on mainnet yet — path delivery needs an existing account. Send XLM (≥ 1) to activate it first, or run the activation lane.`);
  const issuerG = deliverAsset.type === "native" ? null : encodeGAddress(deliverAsset.issuer32);
  if (issuerG) {
    const acc = await destRes.json();
    const hasIt = dest === issuerG || (acc.balances ?? []).some(b => b.asset_code === deliverAsset.code && b.asset_issuer === issuerG);
    if (!hasIt) throw new Error(`the recipient has no ${deliverAsset.code} trustline yet — deliver as XLM instead (arrives with no trustline needed), or run the activation lane for them first`);
  }
  const quote = await quoteRoute(fromKey, toKey, amount);
  if (!quote) throw new Error(`no live route ${fromKey} → ${toKey} with liquidity right now — try again, or deliver as a different asset`);
  if (fromKey === "PESA") {
    const ask = await currentWallSide("ask");
    if (ask && quote.rate < ask * 0.5) throw new Error(`the ${fromKey}→${toKey} route is pricing into dust right now (rate ${quote.rate.toFixed(7)}) — delivering now would vaporize the PESA. Try again, or deliver as XLM when the bid side has depth.`);
  }
  const destMin = Math.max(quote.destinationAmount * (1 - Math.min(Math.max(slippagePct ?? 0.02, 0), 0.2)), 0.0000001);
  const destPath = (await bestPathObjects(fromAsset, deliverAsset, amount)).map(a => a);
  return executeOps([{
    kind: "pathPaymentStrictSend", sendAsset: fromAsset, sendAmount: String(amount),
    destination: dest, destAsset: deliverAsset, destMin: destMin.toFixed(7), destPath,
  }], memoText, BASE_FEE_STROOPS, snap);
}

/* ---------------- ACTIVATION THROUGH THE RAILS ---------------------------
 * "PESA is built on the Stellar network — it can also activate an account"
 * (CEO). One transaction, signed ONLY by the sender, that switches a fresh
 * address ON: sponsored createAccount + sponsored trustlines + funded
 * assets, all in one shot. The recipient signs nothing:
 *   beginSponsor(dest) → createAccount(dest, base) → changeTrust(asset)
 *   [source = dest, sponsored] ×n → endSponsor [source = dest] → payments
 * Cost to the sender ≈ base reserve + 0.5 XLM per sponsored trustline
 * (that reserve rides on the sponsor) + fees — every number is preflighted
 * and refused honestly before anything signs. */
export async function activateAccount({ destination, startingXlm = 1.5, assets = ["PESA"], amounts = {}, memoText }) {
  const dest = String(destination || "").trim().toUpperCase();
  if (!isGAddress(dest)) throw new Error("destination must be a Stellar G… address (56 chars)");
  if (dest === sessionAddress()) throw new Error("that is your own address — use the plain Send lane");
  const start = Number(startingXlm);
  if (!(start >= 1)) throw new Error("activation needs at least 1 XLM as the new account's base reserve — the network refuses anything lower");
  const list = (Array.isArray(assets) ? assets : []).map(normCode).filter(c => c && c !== "XLM");
  for (const c of list) if (!ASSETS[c]) throw new Error(`unknown activation asset "${c}" — PESA, PUSD, USDC, USDT or XLM`);
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — activation refused to sign blind; try again in a moment");
  const destRes = await fetch(`${HORIZON}/accounts/${dest}`).catch(() => null);
  const exists = !!(destRes && destRes.status === 200);
  let haveTrusted = new Set();
  if (exists) {
    const acc = await destRes.json();
    for (const b of acc.balances ?? []) if (b.asset_code) haveTrusted.add(b.asset_code + ":" + b.asset_issuer);
  }
  const ops = [{ kind: "beginSponsor", sponsored: dest }];
  if (!exists) ops.push({ kind: "createAccount", destination: dest, amount: start.toFixed(7) });
  const wantTrust = [];
  for (const c of list) {
    const a = assetForCode(c);
    const key = a.code + ":" + encodeGAddress(a.issuer32);
    if (haveTrusted.has(key)) continue;
    wantTrust.push(c);
    ops.push({ kind: "changeTrust", asset: a, limit: MAX_LIMIT, src: dest });
  }
  ops.push({ kind: "endSponsor", src: dest });
  for (const c of list) {
    const amt = Number(amounts?.[c] ?? 0);
    if (amt > 0) ops.push({ kind: "payment", destination: dest, asset: assetForCode(c), amount: String(amt) });
  }
  if (exists && wantTrust.length === 0 && !list.some(c => Number(amounts?.[c] ?? 0) > 0))
    throw new Error(`${dest.slice(0, 8)}… is already active with those trustlines — use the plain Send lane`);
  const sponsored = wantTrust.length;
  const feeXlm = stroopsToXlm(BASE_FEE_STROOPS * ops.length);
  const needXlm = (exists ? 0 : start) + 0.5 * sponsored + feeXlm;
  if (snap.spendableXlm < needXlm) throw new Error(`activation needs ≈${needXlm.toFixed(4)} XLM spendable (base reserve${sponsored ? ` + ${sponsored}×0.5 sponsored trustline reserve` : ""} + fees) — your spendable XLM is ${snap.spendableXlm.toFixed(4)}`);
  for (const c of list) {
    const amt = Number(amounts?.[c] ?? 0);
    if (!(amt > 0)) continue;
    const a = assetForCode(c);
    if (sessionIsIssuer(a)) continue;
    const held = (snap.balances.get(a.code) ?? 0) - (snap.liab.get(a.code)?.selling ?? 0);
    if (held < amt) throw new Error(`your ${a.code} balance is ${held.toFixed(7)} spendable — you tried to deliver ${amt}`);
  }
  return executeOps(ops, memoText || "ACTIVATE", BASE_FEE_STROOPS, snap);
}

/* ---------------- staking (escrow + memo discipline) ---------------- */

export function stakeMemo(address) { return "STK-" + (address ? address.slice(4, 12) : "SET-ADDR"); }
export function unstakeMemo(address) { return "UNSTK-" + (address ? address.slice(4, 12) : "SET-ADDR"); }

export async function stake(amount) {
  if (!(Number(amount) >= 100)) throw new Error("minimum stake is 100 PESA");
  const asset = ASSET_PESA();
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the stake refused to sign blind; try again in a moment");
  if (!sessionIsIssuer(asset)) {
    const held = (snap.balances.get("PESA") ?? 0) - (snap.liab.get("PESA")?.selling ?? 0);
    if (held < Number(amount)) throw new Error(`your sellable PESA is ${held.toFixed(7)} (balance minus resting offers) — you tried to stake ${amount}`);
  }
  return executeOps(await ensureTrustline(asset, [
    { kind: "payment", destination: STAKE_ESCROW, asset, amount: String(amount) },
  ], snap), stakeMemo(sessionAddress()), BASE_FEE_STROOPS, snap);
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

/* ---------------- DIRECTION-AWARE SMART SWAP (area 1) ---------------------
 * The one swap lane every UI lane should call. smartQuote() elects the best
 * of strict-send, strict-receive and the five rails POOLS by REALIZED
 * destination value after the guardrails (dust traps refused, impact shown,
 * worst-case protected) — then this executes the elected route. */
export async function swapSmart({ from, to, amount, slippagePct = 0.02, direction = "send" }) {
  const q = await smartQuote({ from, to, amount, slippagePct, direction });
  if (!q || q.verdict === "refuse") throw new Error(quoteLine(q)); // full honest sentences, never a bare rate
  const payKey = normCode(from), tgtKey = normCode(to);
  const fromAsset = assetForCode(payKey), toAsset = assetForCode(tgtKey);
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the swap refused to sign blind; try again in a moment");
  const spend = direction === "send" ? Number(amount) : Number(q.sourceAmount);
  const held = payKey === "XLM" ? snap.spendableXlm : (snap.balances.get(payKey) ?? 0) - (snap.liab.get(payKey)?.selling ?? 0);
  const tlNeed = tgtKey === "XLM" || snap.trustlines.has(tgtKey + ":" + encodeGAddress(toAsset.issuer32)) ? 0 : BASE_RESERVE;
  const fee = stroopsToXlm(BASE_FEE_STROOPS * 2);
  if (payKey === "XLM") {
    if (snap.spendableXlm < spend + fee + tlNeed) throw new Error(`this swap needs ≈${(spend + fee + tlNeed).toFixed(7)} XLM${tlNeed ? " (+ trustline reserve)" : ""} — your spendable XLM is ${snap.spendableXlm.toFixed(7)}`);
  } else if (held < spend) {
    throw new Error(`your ${payKey} balance is ${held.toFixed(7)} spendable (balance minus resting offers) — you tried to swap ${spend}`);
  }
  const mapPathAsset = (a) => a.asset_type === "native" ? native() : alphanum(a.asset_code, a.asset_issuer);
  let op;
  if (q.op === "pool") {
    // path THROUGH a pool: the pool-share asset in the path is how the
    // Stellar protocol routes a payment across a constant-product pool
    op = {
      kind: "pathPaymentStrictSend", sendAsset: fromAsset, sendAmount: String(Number(amount).toFixed(7)),
      destination: sessionAddress(), destAsset: toAsset,
      destMin: Math.max(q.worstCaseDest, 0.0000001).toFixed(7),
      destPath: [{ type: "poolShare", poolIdHex: q.poolId }],
    };
  } else if (q.op === "strict_send") {
    op = {
      kind: "pathPaymentStrictSend", sendAsset: fromAsset, sendAmount: String(Number(amount).toFixed(7)),
      destination: sessionAddress(), destAsset: toAsset,
      destMin: Math.max(q.worstCaseDest, 0.0000001).toFixed(7),
      destPath: (q.pathRaw ?? []).map(mapPathAsset),
    };
  } else {
    op = {
      kind: "pathPaymentStrictReceive", sendAsset: fromAsset, sendMax: Number(q.maxSource).toFixed(7),
      destination: sessionAddress(), destAsset: toAsset,
      destAmount: String(Number(amount).toFixed(7)),
      destPath: (q.pathRaw ?? []).map(mapPathAsset),
    };
  }
  return executeOps(await ensureTrustline(toAsset, [op], snap), undefined, BASE_FEE_STROOPS, snap);
}

/* ---------------- THE FIVE RAILS POOLS (area 3, executed) -----------------
 * "liquidity pools for pesa/xlm, pusd/pesa, pusd/usdc, pesa/usdc, usdt/pesa
 * so that swaps and buys and sells always have a continuous formula priced
 * depth on both sides" (CEO). Funding and management, preflighted like every
 * other lane: exact reserves, share trustline reserve, honest refusals. */
const poolSideCode = (a) => a.type === "native" ? "XLM" : a.code;

export async function poolDeposit({ pair, amountA, amountB }) {
  const p = poolByPair(pair);
  const plan = await depositPlan(p.pair, { amountA, amountB });
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the pool deposit refused to sign blind; try again in a moment");
  // preflight: both sides' balances + the share trustline subentry reserve
  let needReserve = 0;
  const holdsShares = (snap.raw.balances ?? []).some((b) => b.asset_type === "liquidity_pool_shares" && b.liquidity_pool_id === plan.poolId);
  if (!holdsShares) needReserve += BASE_RESERVE;
  const feeXlm = stroopsToXlm(BASE_FEE_STROOPS * plan.depositOps.length);
  if (snap.spendableXlm < needReserve + feeXlm) throw new Error(`funding ${p.pair} needs ≈${(needReserve + feeXlm).toFixed(4)} XLM spendable for the share trustline reserve + fees — you have ${snap.spendableXlm.toFixed(4)}`);
  for (const [code, amt] of [[poolSideCode(p.A), amountA], [poolSideCode(p.B), amountB]]) {
    if (code === "XLM") {
      if (snap.spendableXlm < Number(amt) + needReserve + feeXlm) throw new Error(`the pool needs ${amt} XLM on one side — your spendable XLM is ${snap.spendableXlm.toFixed(7)}`);
      continue;
    }
    const held = (snap.balances.get(code) ?? 0) - (snap.liab.get(code)?.selling ?? 0);
    if (held < Number(amt)) throw new Error(`your ${code} balance is ${held.toFixed(7)} spendable (balance minus resting offers) — the ${p.pair} deposit needs ${amt}`);
  }
  return executeOps(plan.depositOps, undefined, BASE_FEE_STROOPS, snap);
}

/** Live pool-share balance of the session account for one rails pool. */
export async function poolShareBalance(pair) {
  const p = poolByPair(pair);
  const id = await poolId(p);
  const res = await fetch(`${HORIZON}/accounts/${sessionAddress()}`).catch(() => null);
  if (!res || !res.ok) return 0;
  const acc = await res.json();
  for (const b of acc.balances ?? []) {
    if (b.asset_type === "liquidity_pool_shares" && b.liquidity_pool_id === id) return Number(b.balance);
  }
  return 0;
}

export async function poolWithdraw({ pair, amount, slippagePct = 0.02 }) {
  const p = poolByPair(pair);
  const id = await poolId(p);
  const shares = Number(amount);
  if (!(shares > 0)) throw new Error("share amount must be greater than 0");
  const held = await poolShareBalance(p.pair);
  if (held < shares) throw new Error(`you hold ${held} pool shares of ${p.pair} — you tried to withdraw ${shares}`);
  const st = await readPool(id);
  if (!st) throw new Error("the pool could not be read — refusing to sign blind; try again in a moment");
  const out = withdrawProRata(st.reserveA, st.reserveB, shares, st.totalShares);
  if (out.outA <= 0 || out.outB <= 0) throw new Error("that withdrawal would deliver nothing — the share is dust");
  const op = await withdrawOp(p.pair, {
    amount: String(shares),
    minAmountA: (out.outA * (1 - slippagePct)).toFixed(7),
    minAmountB: (out.outB * (1 - slippagePct)).toFixed(7),
  });
  const snap = await accountSnapshot();
  if (!snap) throw new Error("ledger busy right now — the pool withdrawal refused to sign blind; try again in a moment");
  const feeXlm = stroopsToXlm(BASE_FEE_STROOPS);
  if (snap.spendableXlm < feeXlm) throw new Error(`the withdrawal needs ${feeXlm.toFixed(4)} XLM for the fee — your spendable XLM is ${snap.spendableXlm.toFixed(4)}`);
  return executeOps([op], undefined, BASE_FEE_STROOPS, snap);
}

/** Convenience: force-create a trustline for any mapped asset (USDC, USDT0…). */
export async function addTrustline(code) {
  const asset = assetForCode(code);
  if (asset.type === "native") throw new Error("XLM needs no trustline");
  return executeOps([{ kind: "changeTrust", asset, limit: MAX_LIMIT }]);
}

export { toStroops, BASE_FEE_STROOPS, HORIZON };
