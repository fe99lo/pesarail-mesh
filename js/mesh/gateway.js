/**
 * gateway.js — the Special Gateway kernel for the PesaRail mesh.
 *
 * WHY THIS EXISTS (CEO directive): the vault-PIN door asked pioneers for key
 * material they never held, the "Recover my secret key" button depended on a
 * Telegram signature plus a desk leg that is suspended, and the fallback
 * minted a NEW address — which the company will not do ("migrating wallet
 * addresses might cost Rectangle a blow; pioneers must not suffer").
 *
 * THE SPECIAL GATEWAY instead runs the other direction: the algorithm finds
 * the ACTIVE wallet first, then that wallet's ORIGINAL secret key is reissued
 * — the same address, never a replacement — through a single-use claim code
 * delivered to the pioneer's own linked Telegram chat. The browser seals it
 * into the ordinary PIN vault afterwards, and every operation (send, sell,
 * buy, swap, stake, withdraw, trade) runs from that vault on any leg.
 *
 * This module has no DOM: the pages own the UI, the relay owns the ceremony
 * trigger, and the runner (ops/gateway-unseal.mjs on the private repo) owns
 * the custody math. The sealed claim uses the EXACT browser-vault envelope
 * format (pesarail.vault.v1 — PBKDF2-SHA256 310k → AES-256-GCM), so a claim
 * opens with the same openEnvelope() a PIN vault uses.
 *
 * Failure doors (every failure has a next step, never a dead end):
 *   - bad code            → envelope stays sealed, retry allowed
 *   - envelope ↔ code pair mismatched → refused, guidance to re-copy both
 *   - address in the claim ≠ derived from the key → refused (integrity)
 *   - unknown address     → classifier explains which door is theirs
 *   - desk asleep         → the gateway does not need the desk at all
 */

import {
  isGAddress,
  keypairFromSeed,
  openEnvelope,
  encodeGAddress,
  encodeSSeed,
  decodeSSeed,
} from "./wallet-kit.js";

export const HORIZON = "https://horizon.stellar.org";
export const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
export const PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC";

/** How a classified address should be onboarded. */
export const GATEWAY_CLASSES = {
  PIONEER: "pioneer",     // active desk-era wallet in platform custody — /gateway reissue
  SELF_CUSTODIAL: "self", // funded, not in the custody index — user holds the key
  UNFUNDED: "unfunded",   // not yet on mainnet — fund to activate
};

/** Short human form of an address: Gabc123…xyz789 */
export function shortAddr(a) {
  const s = String(a || "").trim();
  return s.length > 14 ? s.slice(0, 7) + "…" + s.slice(-6) : s;
}

/** Tolerant parse of a pasted claim envelope: JSON object or JSON string. */
export function parseClaimInput(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  let obj = null;
  try { obj = JSON.parse(t); } catch {
    try { obj = JSON.parse(t.replace(/^[\s\S]*?(\{[\s\S]*\})[\s\S]*$/, "$1")); } catch { return null; }
  }
  if (!obj || typeof obj !== "object") return null;
  if (obj.envelope && typeof obj.envelope === "object") obj = obj.envelope;
  if (obj.v !== 1 || obj.kdf !== "PBKDF2-SHA256") return null;
  for (const f of ["salt", "iv", "ct", "check", "address"]) {
    if (typeof obj[f] !== "string" || !obj[f]) return null;
  }
  return obj;
}

/**
 * Open a sealed gateway claim with its single-use claim code and verify it.
 * Returns { seed32, secret, address } — the secret is the ORIGINAL S… key of
 * the SAME address the claim names; callers must show it once and seal it
 * into the PIN vault immediately.
 *
 * Throws Error with a user-facing message on every failure path.
 */
export async function openClaim(env, code) {
  if (!env) throw new Error("paste the sealed envelope the bot sent you — it is one JSON object starting with {\"v\":1");
  if (!/^[2-9A-HJ-NP-Z]{8}$/.test(String(code || "").trim())) {
    throw new Error("enter the 8-character claim code from the bot (no 0/O/1/I/L in it) — the envelope cannot open without it");
  }
  let seed32;
  try {
    seed32 = await openEnvelope(env, String(code).trim());
  } catch (e) {
    throw new Error(
      (e && e.message && e.message.indexOf("wrong PIN") >= 0
        ? "wrong claim code — the envelope stayed sealed. Re-copy BOTH the code and the envelope from your Telegram chat and try again."
        : "the envelope could not be opened (" + ((e && e.message) || "bad data") + "). Re-copy the exact envelope text from the bot's message."
      )
    );
  }
  const derived = encodeGAddress(keypairFromSeed(seed32).pub32);
  const claimed = String(env.address || "").trim().toUpperCase();
  if (derived !== claimed) {
    throw new Error(
      "integrity check failed: the opened key derives " + shortAddr(derived) +
      " but the envelope names " + shortAddr(claimed) + " — refused. Re-copy the envelope; if it persists, ask the desk."
    );
  }
  return { seed32, secret: encodeSSeed(seed32), address: derived };
}

/** After the claim is open: verify the vault binding will derive the SAME address. */
export function confirmSameAddress(seed32, expectedAddr) {
  const derived = encodeGAddress(keypairFromSeed(seed32).pub32);
  return derived === String(expectedAddr || "").trim().toUpperCase() ? derived : null;
}

/** Check whether the desk (Render) leg is actually awake RIGHT NOW — never a stale flag.
 *  AbortController + manual timeout instead of AbortSignal.timeout: older
 *  Telegram webviews (pre-iOS16 Safari) lack AbortSignal, and the probe must
 *  answer on every device, not fail open to "desk asleep". */
export async function deskAwake(base = "https://pesarail-web-n1rj.onrender.com", timeoutMs = 8000) {
  try {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(String(base).replace(/\/+$/, "") + "/api/health", { signal: ctrl ? ctrl.signal : undefined });
      return res.ok;
    } finally { if (t) clearTimeout(t); }
  } catch { return false; }
}

/**
 * THE ACTIVE-WALLET ALGORITHM: classify a Stellar address by asking the chain
 * and the mesh's identity indexes. Answers "which door is mine?" in one call.
 *
 * Returns { klass, funded, member, linked, trustlines, balances, why }.
 *   PIONEER       → address sits in data/member-wallets.json (desk-era custody
 *                   roster): the Special Gateway reissues its ORIGINAL key.
 *   SELF_CUSTODIAL→ funded on mainnet but absent from the custody index:
 *                   whoever holds its key restores it on the wallet page.
 *   UNFUNDED      → not on mainnet yet: fund it (≥1 XLM base reserve).
 */
export async function classifyAddress(addr) {
  const a = String(addr || "").trim().toUpperCase();
  if (!isGAddress(a)) throw new Error("that is not a Stellar address — 56 characters starting with G");
  const bust = "?t=" + Date.now();
  const [acc, members, registry] = await Promise.all([
    fetch(`${HORIZON}/accounts/${a}`).then(r => (r.ok ? r.json() : null)).catch(() => null),
    fetch("/data/member-wallets.json" + bust).then(r => r.json()).catch(() => null),
    fetch("/data/bot-registry.json" + bust).then(r => r.json()).catch(() => null),
  ]);
  const member = (members?.members || []).find(m => String(m.address || "").toUpperCase() === a) || null;
  const linked = (registry?.links || []).some(l => String(l.address || "").toUpperCase() === a);
  const balances = Array.isArray(acc?.balances) ? acc.balances : [];
  const trustlines = {
    pesa: balances.some(b => b.asset_code === "PESA" && b.asset_issuer === PESA_ISSUER),
    pusd: balances.some(b => b.asset_code === "PUSD" && b.asset_issuer === PUSD_ISSUER),
  };
  let klass;
  if (!acc || !balances.length) klass = GATEWAY_CLASSES.UNFUNDED;
  else if (member) klass = GATEWAY_CLASSES.PIONEER;
  else klass = GATEWAY_CLASSES.SELF_CUSTODIAL;
  const why =
    klass === GATEWAY_CLASSES.PIONEER
      ? "Active pioneer wallet — this address is in the platform custody index (desk-era), funded on mainnet" + (trustlines.pesa ? " and holds PESA" : "") + ". Its ORIGINAL key can be reissued to you through the Special Gateway: send /gateway to the PesaRail bot from your linked Telegram chat, then open this page's Special Login with the claim code the bot sends."
      : klass === GATEWAY_CLASSES.SELF_CUSTODIAL
        ? "Funded on mainnet, created outside the desk era" + (linked ? " and linked to a Telegram chat" : "") + ". If you hold its S… key or 24 words, restore it on the wallet page (Restore → words or PIN vault). If you NEVER held a key for it and it is linked to your chat, /gateway also serves it — custody is checked runner-side before anything is released."
        : "Not on mainnet yet (no account or no balances) — nothing to recover. Fund it with ≥1 XLM to activate, or create a fresh wallet on the wallet page.";
  return { klass, funded: !!balances.length, member, linked, trustlines, balances, why };
}

/** Wrap the claim in the phrase the relay also sends, so both sides agree on single-use semantics. */
export function claimGuidance(address, claimId) {
  return (
    "Special Login steps\n" +
    "1. In the PesaRail Telegram bot, send /gateway from the chat linked to " + shortAddr(address) + (claimId ? " (claim " + claimId + ")" : "") + ".\n" +
    "2. The bot replies with a single-use claim code and, a minute later, your sealed envelope.\n" +
    "3. Come back here — paste the code and the envelope into Special Login.\n" +
    "4. Your ORIGINAL secret key is shown once. Save it, set your PIN — the vault binds the SAME address.\n" +
    "Treat the code like cash: it opens the envelope exactly once."
  );
}

export { decodeSSeed };
