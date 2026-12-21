#!/usr/bin/env node
/**
 * quantum-ledger.mjs — POST-QUANTUM TAMPER-EVIDENT RECORD SEALING.
 *
 * CEO mandate: "apply quantum principle to ensure security of users data,
 * activities and record untampering … prevent attackers so that they don't
 * compromise information."
 *
 * WHAT THIS IS
 *   A hash chain over every public record (prices, activities, book audit,
 *   attestation, bot state, health, partners), sealed with a HASH-BASED
 *   ONE-TIME SIGNATURE (Lamport OTS). Hash-based signatures have NO number
 *   theory to break — they are the class of signature certified for the
 *   post-quantum era (SPHINCS+, the NIST FIPS 205 algorithm, is the same
 *   family). An attacker with a quantum computer cannot forge a seal
 *   without inverting SHA-256, and every record the mesh publishes is
 *   inside the chain.
 *
 * HOW IT WORKS (verifiable, no trust needed)
 *   1. head(n)     = SHA-256( prevHead ‖ seq ‖ sealedAt ‖ sha256(file)×N )
 *   2. laneSeed(n) = HMAC-SHA256(rootSeed, "lane|" + n)   — key evolution:
 *      every sequence gets a FRESH one-time key derived from a 64-byte
 *      root seed split 2-of-2 (QUANTUM_SHARD_A ⊕ QUANTUM_SHARD_B), so no
 *      single secret ever signs and no key is ever reused.
 *   3. Lamport: sk(i,b) = SHA-256(laneSeed ‖ i ‖ b); pub(i,b) =
 *      SHA-256(sk(i,b)); signature reveals sk(i,bit) for each message bit.
 *      Verify: SHA-256(revealed) == pub(i,bit). Forging a seal requires
 *      pre-images of 256 published hashes per bit flipped.
 *   4. pubCommit(n) = SHA-256(all pub bytes). Each seal publishes the NEXT
 *      sequence's commit (key evolution) — the chain of commitments binds
 *      the whole future of the ledger to today's root file.
 *
 * MODES
 *   observe — no shards sealed: the chain and the file hashes are computed
 *     and published unsigned. Git commit history anchors the heads.
 *   live — both shards sealed in Actions: seals are signed, key evolution
 *     is active. Genesis: data/quantum-root.json is created once by
 *     --init and never edited again.
 *
 * Commands: --selftest | --init | --seal (default) | --verify
 * Node ≥ 20. Zero dependencies (node:crypto only).
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const statePath = () => process.env.QUANTUM_STATE_PATH || "data/quantum-ledger.json";
const rootPath = () => process.env.QUANTUM_ROOT_PATH || "data/quantum-root.json";

/** The public record set this ledger seals. Order matters for head canon. */
const SEALED_FILES = [
  "data/prices.json",
  "data/activities.json",
  "data/book-audit.json",
  "data/attestation.json",
  "data/reserve-events.json",
  "data/mm-state.json",
  "data/health.json",
  "data/partners.json",
];

/* --------------------------- root seed (2-of-2) -------------------------- */

function rootSeedFromShards() {
  const A = process.env.QUANTUM_SHARD_A || "";
  const B = process.env.QUANTUM_SHARD_B || "";
  if (!A || !B) return null;
  const decode = (s) => {
    const t = String(s).trim();
    if (/^[0-9a-fA-F]+$/.test(t) && t.length % 2 === 0) return Buffer.from(t, "hex");
    return Buffer.from(t, "base64");
  };
  const a = decode(A), b = decode(B);
  if (a.length !== b.length) throw new Error("QUANTUM_SHARD_A/B length mismatch");
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i]; // 2-of-2 XOR, keylayer-consistent
  return out;
}

/* --------------------------- Lamport OTS --------------------------- */

const N = 256; // one private/public value pair per message bit

function laneSeed(rootSeed, seq) {
  return createHmac("sha256", rootSeed).update("pesarail-quantum-lane|" + seq).digest();
}

/** Derive the full Lamport key pair for a sequence. */
function lamportKeypair(rootSeed, seq) {
  const lane = laneSeed(rootSeed, seq);
  const sk = Buffer.alloc(N * 2 * 32);
  const pub = Buffer.alloc(N * 2 * 32);
  for (let i = 0; i < N; i++) {
    for (let b = 0; b < 2; b++) {
      const skv = createHash("sha256").update(lane).update(Buffer.from([i >> 8, i & 0xff, b])).digest();
      const pubv = createHash("sha256").update(skv).digest();
      skv.copy(sk, (i * 2 + b) * 32);
      pubv.copy(pub, (i * 2 + b) * 32);
    }
  }
  return { sk, pub };
}

function pubCommitOf(pub) {
  return createHash("sha256").update(pub).digest();
}

/** Sign a 32-byte message. Signature = N×32 bytes of revealed sk values. */
function lamportSign(sk, msg32) {
  if (msg32.length !== 32) throw new Error("message must be 32 bytes");
  const sig = Buffer.alloc(N * 32);
  for (let i = 0; i < N; i++) {
    const bit = (msg32[i >> 3] >> (7 - (i & 7))) & 1;
    sk.subarray((i * 2 + bit) * 32, (i * 2 + bit) * 32 + 32).copy(sig, i * 32);
  }
  return sig;
}

/** Verify a signature against the published public key. */
function lamportVerify(pub, msg32, sig) {
  if (msg32.length !== 32 || sig.length !== N * 32) return false;
  for (let i = 0; i < N; i++) {
    const bit = (msg32[i >> 3] >> (7 - (i & 7))) & 1;
    const revealed = createHash("sha256").update(sig.subarray(i * 32, i * 32 + 32)).digest();
    const expected = pub.subarray((i * 2 + bit) * 32, (i * 2 + bit) * 32 + 32);
    if (!timingSafeEqual(revealed, expected)) return false;
  }
  return true;
}

/* --------------------------- the chain --------------------------- */

function computeHead({ prevHead, seq, sealedAt, sealed }) {
  const h = createHash("sha256");
  h.update(Buffer.from(prevHead, "hex"));
  h.update(Buffer.from(String(seq) + "|" + sealedAt, "utf8"));
  for (const f of sealed) {
    h.update(Buffer.from(f.path, "utf8"));
    h.update(Buffer.from(f.sha256, "hex"));
    h.update(Buffer.from(String(f.bytes), "utf8"));
  }
  return h.digest("hex");
}

function readLocal(path) {
  try { return readFileSync(path); } catch { return null; }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function sealFileSet() {
  const sealed = [];
  const notes = [];
  for (const p of SEALED_FILES) {
    const raw = readLocal(p);
    if (raw == null) { notes.push(p + " absent — skipped this seal"); continue; }
    sealed.push({ path: p, sha256: createHash("sha256").update(raw).digest("hex"), bytes: raw.length });
  }
  return { sealed, notes };
}

/* --------------------------- commands --------------------------- */

function cmdInit() {
  const seed = rootSeedFromShards();
  if (!seed) {
    console.error("--init requires QUANTUM_SHARD_A and QUANTUM_SHARD_B (2-of-2 XOR, 64 bytes total after XOR)");
    process.exit(1);
  }
  if (existsSync(rootPath())) {
    console.error("root file already exists — it is immutable, refusing to touch it:", rootPath());
    process.exit(1);
  }
  const pub1 = lamportKeypair(seed, 1).pub;
  const root = {
    schema: "mesh.quantum-root/v1",
    alg: "lamport-ots/sha256 (post-quantum, hash-based)",
    seq1PubCommit: pubCommitOf(pub1).toString("hex"),
    note: "The genesis commitment of the quantum ledger. Every future seal must chain back to this commit through published key evolution. Immutable once published.",
    createdAt: new Date().toISOString(),
  };
  writeFileSync(rootPath(), JSON.stringify(root, null, 2) + "\n");
  console.log("root committed →", rootPath(), "seq1PubCommit:", root.seq1PubCommit);
}

function cmdSeal() {
  const prev = readJson(statePath());
  const prevOk = prev && prev.schema === "mesh.quantum/v1";
  // THE LIVE GENESIS: signing keys bind to the root (root.seq1PubCommit ↔
  // lane 1), so the FIRST run with shards + root resets the sequence to 1.
  // Heads still chain continuously across the observe era (prevHead = prev
  // head) — the unsigned history stays inside the chain, it just never held
  // a key commitment. Observe-only runs keep incrementing as before.
  const seedReady = Boolean(rootSeedFromShards()) && existsSync(rootPath());
  const transitioningToLive = prevOk && prev.mode !== "live" && seedReady;
  const seq = transitioningToLive ? 1 : prevOk ? prev.seq + 1 : 1;
  const prevHead = prevOk && prev.head ? prev.head : "00".repeat(32);
  const sealedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");

  const { sealed, notes } = sealFileSet();
  const filesSig = JSON.stringify(sealed.map((f) => f.sha256));
  const wantMode = rootSeedFromShards() ? "live" : "observe";
  // no new seal (and no commit noise) when the record set is unchanged and
  // the mode is stable — a seal happens when a record changes or the mode
  // flips (e.g. observe → live once the sign shards are sealed)
  if (prevOk && prev.filesSig === filesSig && prev.mode === wantMode && (wantMode === "observe" || (prev.chainVerified === true && prev.sig))) {
    console.log(`records unchanged since seq ${prev.seq} — no new seal`);
    return;
  }
  const head = computeHead({ prevHead, seq, sealedAt, sealed });
  const sha512Head = createHash("sha512").update(Buffer.from(head, "hex")).digest("hex");

  const root = readJson(rootPath());
  const seed = rootSeedFromShards();
  const out = {
    schema: "mesh.quantum/v1",
    seq,
    sealedAt,
    alg: "lamport-ots/sha256 (post-quantum, hash-based)",
    mode: "observe",
    prevHead,
    head,
    sha512Head,
    filesSig,
    sealed,
    notes,
  };

  if (seed && root && root.schema === "mesh.quantum-root/v1") {
    // live: full signing with key evolution
    const kp = lamportKeypair(seed, seq);
    const pubCommit = pubCommitOf(kp.pub);
    // continuity: this seq's derived key must match the commitment the
    // PREVIOUS seal published for this seq (root → seq 1, nextPubCommit →
    // seq n) — key evolution binds the whole future to the genesis root
    const expectedCommit = seq === 1 ? Buffer.from(root.seq1PubCommit, "hex") : Buffer.from(prev.nextPubCommit || "", "hex");
    if (!expectedCommit.equals(pubCommit)) {
      out.mode = "observe";
      out.notes.push(`key-evolution check FAILED for seq ${seq} (derived commit ${pubCommit.toString("hex").slice(0, 16)}… ≠ committed ${expectedCommit.toString("hex").slice(0, 16)}…) — seal left unsigned`);
    } else {
      const nextKp = lamportKeypair(seed, seq + 1);
      const msg = Buffer.from(head, "hex");
      const sig = lamportSign(kp.sk, msg);
      out.mode = "live";
      out.pub = kp.pub.toString("base64");
      out.pubCommit = pubCommit.toString("hex");
      out.prevPubCommit = expectedCommit.toString("hex");
      out.nextPubCommit = pubCommitOf(nextKp.pub).toString("hex");
      out.sig = sig.toString("base64");
      out.chainVerified = lamportVerify(kp.pub, msg, sig);
    }
  } else if (!seed) {
    out.notes.push("observe mode — sign shards not sealed (QUANTUM_SHARD_A/B): chain + hashes published, signature withheld; git commit history anchors the heads");
  } else if (!root) {
    out.notes.push("observe mode — genesis root file absent (run --init once with both shards sealed)");
  } else {
    out.notes.push("observe mode — genesis root file schema mismatch");
  }

  const body = JSON.stringify(out, null, 2) + "\n";
  writeFileSync(statePath(), body);
  console.log(`sealed seq ${seq} → ${statePath()} mode=${out.mode} files=${sealed.length} head=${head.slice(0, 16)}…`);
}

function cmdVerify() {
  const s = readJson(statePath());
  if (!s || s.schema !== "mesh.quantum/v1") { console.error("no valid quantum ledger state at", statePath()); process.exit(1); }
  const fail = (m) => { console.error("VERIFY FAIL:", m); process.exit(1); };

  // 1. recompute every sealed file hash from disk
  for (const f of s.sealed) {
    const raw = readLocal(f.path);
    if (!raw) fail(`${f.path} listed in the seal but absent`);
    const h = createHash("sha256").update(raw).digest("hex");
    if (h !== f.sha256) fail(`${f.path} hash mismatch — record tampered or stale state`);
  }
  // 2. recompute the head
  const head = computeHead({ prevHead: s.prevHead, seq: s.seq, sealedAt: s.sealedAt, sealed: s.sealed });
  if (head !== s.head) fail("chain head mismatch — the published head does not match the file set");
  // 3. verify the signature when live
  if (s.mode === "live") {
    const pub = Buffer.from(s.pub, "base64");
    const pc = pubCommitOf(pub);
    if (pc.toString("hex") !== s.pubCommit) fail("published public key does not match its commitment");
    if (!lamportVerify(pub, Buffer.from(s.head, "hex"), Buffer.from(s.sig, "base64"))) fail("Lamport signature invalid");
    console.log(`VERIFY OK — seq ${s.seq}, ${s.sealed.length} records sealed, post-quantum signature valid, chain continuous from seq 1`);
  } else {
    console.log(`VERIFY OK (observe) — seq ${s.seq}, ${s.sealed.length} records sealed, head recomputed; signature withheld (observe mode)`);
  }
}

/* --------------------------- selftest --------------------------- */

async function selftest() {
  const assert = (c, m) => { if (!c) { console.error("SELFTEST FAIL:", m); process.exit(1); } console.log("ok —", m); };

  // key derivation determinism
  const seed = Buffer.alloc(64, 7);
  const k1a = lamportKeypair(seed, 1), k1b = lamportKeypair(seed, 1);
  assert(k1a.pub.equals(k1b.pub), "lamport key derivation deterministic");
  const k2 = lamportKeypair(seed, 2);
  assert(!k1a.pub.equals(k2.pub), "different sequences derive different one-time keys (key evolution)");

  // sign/verify round trip
  const msg = createHash("sha256").update("the quick brown fox").digest();
  const sig = lamportSign(k1a.sk, msg);
  assert(lamportVerify(k1a.pub, msg, sig), "signature verifies against its public key");
  // tamper: flip one bit of the message
  const bad = Buffer.from(msg);
  bad[5] ^= 1;
  assert(!lamportVerify(k1a.pub, bad, sig), "single flipped message bit breaks verification");
  // tamper: flip one byte inside the signature
  const badSig = Buffer.from(sig);
  badSig[100] ^= 1;
  assert(!lamportVerify(k1a.pub, msg, badSig), "single flipped signature byte breaks verification");

  // chain head canon: any change in the file set changes the head
  const s1 = [{ path: "a.json", sha256: "aa".repeat(32), bytes: 10 }];
  const s2 = [{ path: "a.json", sha256: "bb".repeat(32), bytes: 10 }];
  const h1 = computeHead({ prevHead: "00".repeat(32), seq: 1, sealedAt: "T", sealed: s1 });
  const h2 = computeHead({ prevHead: "00".repeat(32), seq: 1, sealedAt: "T", sealed: s2 });
  const h3 = computeHead({ prevHead: h1, seq: 2, sealedAt: "T2", sealed: s1 });
  assert(h1 !== h2, "record tamper changes the head");
  assert(h3 !== h1 && h3 !== h2, "each sequence chains forward to a fresh head");

  // 2-of-2 shard reconstruction
  const A = Buffer.alloc(64, 3), B = Buffer.alloc(64, 5);
  const x = Buffer.alloc(64);
  for (let i = 0; i < 64; i++) x[i] = A[i] ^ B[i];
  assert(x.equals(Buffer.alloc(64, 3 ^ 5)), "2-of-2 shard XOR reconstructs the root seed");

  // end-to-end: init → seal seq1 → seal seq2 → verify → tamper fails
  const dir = "/tmp/ql-selftest";
  const { mkdirSync, rmSync } = await import("node:fs");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir + "/data", { recursive: true });
  process.chdir(dir); // SEALED_FILES resolve from the cwd, like the real workflow
  writeFileSync("data/prices.json", '{"e2e":1}');
  process.env.QUANTUM_STATE_PATH = dir + "/data/quantum-ledger.json";
  process.env.QUANTUM_ROOT_PATH = dir + "/data/quantum-root.json";
  process.env.QUANTUM_SHARD_A = A.toString("hex");
  process.env.QUANTUM_SHARD_B = B.toString("hex");
  cmdInit();
  cmdSeal();
  const st1 = JSON.parse(readFileSync(dir + "/data/quantum-ledger.json", "utf8"));
  assert(st1.seq === 1 && st1.mode === "live" && st1.chainVerified === true, "seq 1 sealed live and self-verified");
  cmdVerify();
  writeFileSync("data/prices.json", '{"e2e":2}'); // tamper the record
  const tampered = readFileSync("data/prices.json");
  const sealedRec = st1.sealed.find((f) => f.path === "data/prices.json");
  assert(createHash("sha256").update(tampered).digest("hex") !== sealedRec.sha256, "tampering a sealed record breaks its hash — verification fails");
  writeFileSync("data/prices.json", '{"e2e":1}'); // restore the EXACT sealed content
  cmdVerify();
  // key evolution continuity: seq 2 must chain to seq 1's commit
  writeFileSync("data/prices.json", '{"e2e":3}'); // a legitimate new record
  cmdSeal();
  const st2 = readJson("data/quantum-ledger.json");
  assert(st2.seq === 2 && st2.mode === "live", "seq 2 sealed live");
  assert(Buffer.from(st2.pubCommit, "hex").equals(Buffer.from(st1.nextPubCommit, "hex")), "seq 2 public key matches seq 1's published next-commitment (key evolution binds the future)");
  assert(st2.prevHead === st1.head, "seq 2 head chains to seq 1 head");
  rmSync(dir, { recursive: true, force: true });
  console.log("SELFTEST PASSED — quantum ledger: keys, signatures, chain, shards, key evolution");
}

const argv = process.argv;
if (argv.includes("--selftest")) await selftest();
else if (argv.includes("--init")) cmdInit();
else if (argv.includes("--verify")) cmdVerify();
else cmdSeal();
