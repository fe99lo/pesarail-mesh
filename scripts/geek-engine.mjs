#!/usr/bin/env node
/**
 * geek-engine.mjs — the GEEK settlement engine (GitHub Actions node).
 *
 * Serverless by the mesh's own pattern: git is the database, Actions runners
 * are the nodes. Claim memos (GEEK1|game|pesa|nonce) arrive as 0.0000001-XLM
 * payments TO the geek treasury — signed by the player, public on the ledger.
 * The engine reads that stream, applies the guards (dedupe, per-address daily
 * cap, treasury daily budget, minimum claim), and pays PESA from the treasury
 * to the player address. Without GEEK_TREASURY_SECRET it runs DRY-RUN and
 * records plans only — honest by design, nothing is faked.
 *
 * Inputs:  env GEEK_TREASURY_SECRET (optional), repo files data/geek.json,
 *          data/geek/paid.jsonl (append-only log).
 * Output:  data/geek/paid.jsonl updated; console summary.
 * Zero npm dependencies: uses node:crypto + fetch + js/vendor/nacl-fast.js +
 * js/mesh/tx.js (the same cross-validated tx module the browser uses).
 */

import { createRequire } from "node:module";
import { readFileSync, appendFileSync, existsSync } from "node:fs";

const require = createRequire(import.meta.url);
const nacl = require(new URL("../js/vendor/nacl-fast.js", import.meta.url).pathname);
globalThis.nacl = nacl;

const HZ = "https://horizon.stellar.org";
const cfg = JSON.parse(readFileSync(new URL("../data/geek.json", import.meta.url), "utf8"));
const PAID_PATH = new URL("../data/geek/paid.jsonl", import.meta.url);
const PAID = existsSync(PAID_PATH) ? readFileSync(PAID_PATH, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

const secret = process.env.GEEK_TREASURY_SECRET || "";
const DRY = !(secret && secret.startsWith("S") && secret.length === 56);
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const log = (m) => console.log("[geek] " + m);

async function hz(path) {
  const r = await fetch(HZ + path);
  if (!r.ok) throw new Error(`horizon ${r.status} on ${path}`);
  return r.json();
}

function treasurySeed() {
  if (DRY) return null;
  // S… → raw 32-byte seed via the vendor strkey (through wallet-kit is browser-side; do it here)
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const s = secret.trim();
  let bits = 0, acc = 0; const out = [];
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error("bad char in GEEK_TREASURY_SECRET");
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  const bytes = Buffer.from(out);
  const body = bytes.subarray(0, bytes.length - 2);
  const stored = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  let crc = 0;
  for (const b of body) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1; crc &= 0xffff; }
  if (crc !== stored) throw new Error("GEEK_TREASURY_SECRET checksum failed");
  if (body[0] !== 18 << 3) throw new Error("GEEK_TREASURY_SECRET is not an S-seed");
  return new Uint8Array(body.slice(1));
}

async function main() {
  if (!cfg.treasury || !cfg.treasury.startsWith("G")) {
    log("data/geek.json has no treasury address yet — DRY-RUN scaffold only. CEO: set data/geek.json treasury + GEEK_TREASURY_SECRET.");
  }
  if (DRY) log("DRY-RUN mode: no GEEK_TREASURY_SECRET (or invalid). Plans recorded, nothing signed.");

  if (!cfg.treasury || !cfg.treasury.startsWith("G")) {
    // still write the run marker so the CEO sees the engine alive
    appendFileSync(PAID_PATH, JSON.stringify({ at: now(), status: "engine-alive", mode: DRY ? "dry-run" : "live", note: "set data/geek.json treasury + GEEK_TREASURY_SECRET to activate" }) + "\n");
    return;
  }

  // 1) read the claim stream: payments TO the treasury
  const pays = await hz(`/accounts/${cfg.treasury}/payments?limit=100&order=desc`);
  const records = (pays._embedded?.records ?? []).filter((p) => p.type === "payment" && p.to === cfg.treasury && p.transaction_successful !== false);

  // 2) parse claims
  const claims = [];
  for (const p of records) {
    const memo = typeof p.transaction_memo_type === "undefined" ? p.transaction_memo_type : p.transaction_memo_type;
    void memo;
    // payment records carry transaction_memo_* only in some shapes; fetch tx memo via tx hash
    claims.push({ src: p.from, amount: Number(p.amount), tx: p.transaction_hash, at: p.created_at });
  }
  // enrich with memos (batched per tx)
  const memoCache = new Map();
  for (const c of claims.slice(0, 50)) {
    if (!memoCache.has(c.tx)) {
      try { const t = await hz(`/transactions/${c.tx}`); memoCache.set(c.tx, t.memo || ""); } catch { memoCache.set(c.tx, ""); }
    }
    c.memo = memoCache.get(c.tx);
  }

  // 3) guards
  const seenNonces = new Set(PAID.filter((x) => x.nonce).map((x) => x.nonce));
  const earnedTodayByAddr = new Map();
  for (const x of PAID) {
    if (x.at?.slice(0, 10) === today() && x.status === "paid") {
      earnedTodayByAddr.set(x.player, (earnedTodayByAddr.get(x.player) ?? 0) + x.pesa);
    }
  }
  const R = cfg.rules;
  const plans = [];
  for (const c of claims) {
    const m = /^GEEK1\|([a-z]+)\|([\d.]+)\|([a-z0-9]+)$/i.exec(c.memo || "");
    if (!m) continue;
    const [, game, pesaStr, nonce] = m;
    const pesa = Number(pesaStr);
    const addr = c.src;
    if (seenNonces.has(nonce)) { plans.push({ at: now(), status: "duplicate", nonce }); continue; }
    if (!(pesa >= R.minClaimPesa)) { plans.push({ at: now(), status: "below-min", player: addr, pesa, nonce }); continue; }
    const already = earnedTodayByAddr.get(addr) ?? 0;
    if (already >= R.dailyCapPesaPerAddress) { plans.push({ at: now(), status: "cap-address", player: addr, pesa, nonce }); continue; }
    const allowed = Math.min(pesa, R.dailyCapPesaPerAddress - already);
    const treasuryToday = PAID.filter((x) => x.at?.slice(0, 10) === today() && x.status === "paid").reduce((s, x) => s + x.pesa, 0);
    if (treasuryToday + allowed > R.dailyCapPesaTreasury) { plans.push({ at: now(), status: "cap-treasury", player: addr, pesa, nonce }); continue; }
    plans.push({ at: now(), status: "plan", player: addr, game, pesa: Math.round(allowed * 1e7) / 1e7, nonce, tx: c.tx });
  }

  // 4) settle (live) or record plans (dry-run)
  for (const plan of plans.filter((p) => p.status === "plan")) {
    if (DRY) {
      plan.status = "pending-dry-run";
      continue;
    }
    try {
      const txMod = await import(new URL("../js/mesh/tx.js", import.meta.url).pathname);
      const { pub32 } = nacl.sign.keyPair.fromSeed(treasurySeed());
      const treasuryG = Buffer.from(pub32).toString();
      void treasuryG;
      // encode via kit strkey reimplementation (parity with wallet-kit)
      const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
      const enc = (raw) => {
        const body = Buffer.alloc(33); body[0] = 6 << 3; Buffer.from(raw).copy(body, 1);
        let crc = 0; for (const b of body) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1; crc &= 0xffff; }
        const full = Buffer.alloc(35); Buffer.from(body).copy(full, 0); full[33] = crc & 0xff; full[34] = (crc >>> 8) & 0xff;
        let bits = 0, acc = 0, s = "";
        for (const b of full) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; s += B32[(acc >>> bits) & 31]; } }
        return s;
      };
      const treasAddr = enc(pub32);
      // CUSTODY GATE — the sealed seed must derive EXACTLY the configured
      // treasury before any signature happens (the treasury-ops pattern).
      // A stale/mismatched seed can never move funds by accident.
      if (treasAddr !== cfg.treasury) throw new Error("GEEK_TREASURY_SECRET derives " + treasAddr.slice(0, 12) + "… but data/geek.json treasury is " + cfg.treasury.slice(0, 12) + "… — refusing to sign (gated)");
      const seq = await txMod.accountSequence(treasAddr);
      if (seq === null) throw new Error("treasury account not funded");
      function decodeG(g) {
        const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        const clean = g.trim().toUpperCase();
        let bits = 0, acc = 0; const out = [];
        for (const ch of clean) { const v = B32.indexOf(ch); if (v < 0) throw new Error("bad issuer strkey"); acc = (acc << 5) | v; bits += 5; if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); } }
        const bytes = Buffer.from(out);
        const body = bytes.subarray(0, bytes.length - 2);
        const stored = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
        let crc = 0;
        for (const b of body) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1; crc &= 0xffff; }
        if (crc !== stored || body[0] !== 6 << 3) throw new Error("issuer strkey invalid");
        return new Uint8Array(body.slice(1));
      }
      const spec = {
        sourceG: treasAddr,
        sequence: seq + 1n,
        memoText: "GEEK-PAY",
        operations: [{ kind: "payment", destination: plan.player, asset: { type: "alphanum4", code: cfg.asset.code, issuer32: decodeG(cfg.asset.issuer) }, amount: String(plan.pesa) }],
      };
      const b64 = await txMod.buildSignedEnvelopeB64(spec, treasurySeed(), treasAddr);
      const res = await txMod.submitEnvelope(b64);
      if (res.ok) { plan.status = "paid"; plan.payTx = res.hash; }
      else { plan.status = "failed"; plan.error = res.error; }
    } catch (e) {
      plan.status = "error";
      plan.error = String(e.message || e).slice(0, 200);
    }
  }

  // 5) commit the log
  for (const p of plans) appendFileSync(PAID_PATH, JSON.stringify(p) + "\n");
  const paid = plans.filter((p) => p.status === "paid").length;
  log(`claims considered=${claims.length} plans=${plans.length} paid=${paid} dryRun=${DRY}`);
}

main().catch((e) => { console.error("[geek] fatal:", e); process.exit(0); });
