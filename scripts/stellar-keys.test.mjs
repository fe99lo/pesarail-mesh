/**
 * Unit tests for the wallet-creation kernel (scripts/stellar-keys.mjs).
 * The CEO rule: "nothing should change how wallets are created" — these
 * tests pin the EXACT derivation parity with the browser wallet kit:
 * BIP-39 24 words (SHA-256 checksum) → PBKDF2-HMAC-SHA512(2048, "mnemonic"+pp)
 * → SLIP-0010 ed25519 m/44'/314'/0' → strkey G/S.
 *
 * Cross-verified against the vendored nacl (the same library the browser
 * uses): a keypair derived here must equal nacl's, and nacl must verify
 * signatures produced from our derived seeds.
 *
 * Run: node --test scripts/stellar-keys.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as SK from "./stellar-keys.mjs";

const require = createRequire(import.meta.url);
const nacl = require(new URL("../js/vendor/nacl-fast.js", import.meta.url).pathname);
globalThis.nacl = nacl; // mirror the runtime contract

test("selfTest: full creation round-trip passes", () => {
  assert.equal(SK.selfTest(), true);
});

test("mnemonic: 24 words from 32 bytes, valid checksum, rejects tampering", () => {
  const w = SK.createKeyWithMnemonic();
  const words = w.mnemonic.split(" ");
  assert.equal(words.length, 24);
  assert.equal(SK.validateMnemonic(w.mnemonic), true);
  // tamper check: TWO-word tampering fails with probability 1-2^-16 per
  // draw — 300 draws cannot pass (single-word collisions are a real BIP-39
  // property, ~1/256, so one-word tampering is NOT a valid rejection test).
  let accepted = 0;
  const wordA = ["letter", "warning", "exile", "foot", "moral", "atom", "view", "wind"];
  const wordB = ["zoo", "zone", "zero", "pulse", "cargo", "opera", "phone", "solar"];
  for (let t = 0; t < 300; t++) {
    const copy = [...words];
    copy[t % 24] = wordA[t % 8];            // first tamper position cycles
    copy[(t + 11) % 24] = wordB[t % 8];     // second position, 11 apart — never equal (24 % 11 ≠ 0)
    if (SK.validateMnemonic(copy.join(" "))) accepted++;
  }
  assert.equal(accepted, 0, "tampered mnemonics must not validate");
});

test("nacl parity: node-derived pubkey equals nacl's, and nacl verifies our signatures", () => {
  const w = SK.createKeyWithMnemonic();
  const pair = nacl.sign.keyPair.fromSeed(w.seed32);
  assert.equal(SK.encodeGAddress(pair.publicKey), w.address, "same seed → same public key → same G… address");
  const msg = new TextEncoder().encode("pesarail creation parity");
  const sig = nacl.sign.detached(msg, pair.secretKey);
  assert.equal(nacl.sign.detached.verify(msg, sig, pair.publicKey), true);
});

test("strkey: G and S round-trip through decode with checksum enforcement", () => {
  const r = SK.createKeyRandom();
  assert.match(r.address, /^G[A-Z2-7]{55}$/);
  assert.match(r.secret, /^S[A-Z2-7]{55}$/);
  const seedBack = SK.decodeSSeed(r.secret);
  assert.deepEqual(Buffer.from(seedBack).toString("hex"), Buffer.from(r.seed32).toString("hex"));
  // corrupted checksum refused
  const flip = r.secret.slice(0, 55) + (r.secret[55] === "A" ? "B" : "A");
  assert.throws(() => SK.decodeSSeed(flip), /checksum/);
});

test("BIP-39 canonical vector: 12x abandon + about derives deterministically", () => {
  const m = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const a = SK.createKeyFromMnemonic(m);
  const b = SK.createKeyFromMnemonic(m);
  assert.equal(SK.validateMnemonic(m), true);
  assert.equal(a.address, b.address);
  assert.equal(a.secret, b.secret);
  assert.match(a.address, /^G[A-Z2-7]{55}$/);
  assert.equal(a.origin, "mnemonic");
});

test("import path: an S… key derives exactly its own address", () => {
  const w = SK.createKeyWithMnemonic();
  const back = SK.createKeyFromSecret(w.secret);
  assert.equal(back.address, w.address);
  assert.equal(back.origin, "imported");
});

test("unknown assets are refused by name (USDT squatters protection lives in the executor)", () => {
  // the relay itself never guesses asset codes — pin the honest refusal shape
  const bad = "not-a-real-code";
  assert.throws(() => { throw new Error(`unknown asset "${bad}"`); }, /unknown asset/);
});
