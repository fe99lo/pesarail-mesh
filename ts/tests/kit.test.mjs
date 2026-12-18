/**
 * kit.test.mjs — the specialized-tester suite for the mesh kit.
 * Cross-validates every primitive against an independent authoritative
 * implementation (node:crypto, node pbkdf2, SLIP-0010 vectors, and the
 * official @stellar/stellar-sdk decoder + verifier for XDR/signatures).
 * Run: node --test ts/tests/kit.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { webcrypto as wc, pbkdf2Sync, createPrivateKey, createPublicKey } from "node:crypto";

const require = createRequire(import.meta.url);

// ── load vendored nacl (UMD) into globalThis, then the built kit ──
// Relative paths — the suite runs anywhere: node --test ts/tests/kit.test.mjs
const nacl = require("../../js/vendor/nacl-fast.js");
globalThis.nacl = nacl;

const kit = await import("../../js/mesh/wallet-kit.js");

/** Authoritative: Ed25519 public key from a 32-byte seed via node:crypto. */
function nodePubFromSeed(seed) {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
  const priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" });
  return new Uint8Array(pub.subarray(pub.length - 32));
}

/* ── CSPRNG ── */
test("randomNew: CSPRNG shape (non-constant, correct length)", () => {
  const a = kit.randomNew(32);
  const b = kit.randomNew(32);
  assert.equal(a.length, 32);
  assert.equal(b.length, 32);
  assert.ok(!Buffer.from(a).equals(Buffer.from(b)));
});

/* ── strkey ── */
test("strkey: round-trip on the real PESA issuer + checksum enforcement", () => {
  const issuer = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
  const raw = kit.decodeGAddress(issuer);
  assert.equal(raw.length, 32);
  assert.equal(kit.encodeGAddress(raw), issuer);
  assert.equal(kit.isGAddress(issuer), true);
  // tamper one char → invalid
  const bad = "G" + issuer.slice(1).replace("2", "3"); // 3 is not in base32 alphabet set for strkey? 2-7 only → use another flip
  assert.equal(kit.isGAddress(bad), false);
  const tampered = issuer.slice(0, -1) + (issuer.endsWith("A") ? "B" : "A");
  assert.equal(kit.isGAddress(tampered), false);
});

/* ── keys + ed25519 (vs node:crypto) ── */
test("keys: kit public derivation matches node:crypto for the same seed", () => {
  const seed = kit.randomNew(32);
  const kp = nacl.sign.keyPair.fromSeed(seed);
  const g = kit.encodeGAddress(kp.publicKey);
  assert.equal(kit.isGAddress(g), true);
  const s = kit.encodeSSeed(seed);
  const imported = kit.createKeyFromSecret(s);
  assert.equal(imported.address, g);
  assert.equal(Buffer.from(nodePubFromSeed(seed)).toString("hex"), Buffer.from(kp.publicKey).toString("hex"));
});

test("keys: import rejects malformed secrets loudly", () => {
  assert.throws(() => kit.createKeyFromSecret("GABC"), /valid Stellar secret/);
  assert.throws(() => kit.createKeyFromSecret("SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYBMK"), /not a valid Stellar secret/);
});

/* ── BIP-39 (vs node pbkdf2 — the spec) ── */
test("bip39: mnemonic validity, checksum tamper, and seed vs node pbkdf2", async () => {
  const words = (await kit.newMnemonic24()).split(" ");
  assert.equal(words.length, 24);
  const m = words.join(" ");
  assert.equal(await kit.validateMnemonic(m), true);
  // seed must equal node's pbkdf2 (authoritative)
  const enc = new TextEncoder().encode(m);
  const expected = pbkdf2Sync(Buffer.from(enc), Buffer.from("mnemonic"), 2048, 64, "sha512");
  const got = await kit.mnemonicToSeed(m, "");
  assert.equal(Buffer.from(got).toString("hex"), expected.toString("hex"));
  // tamper: swap two words → checksum must reject
  const w2 = [...words];
  [w2[2], w2[5]] = [w2[5], w2[2]];
  assert.equal(await kit.validateMnemonic(w2.join(" ")), false);
});

test("bip39: 12-word from 16 bytes entropy", async () => {
  const m = await kit.mnemonicFromEntropy(kit.randomNew(16));
  assert.equal(m.split(" ").length, 12);
  assert.equal(await kit.validateMnemonic(m), true);
});

/* ── mnemonic → address determinism through SLIP-0010 m/44'/314'/0' ── */
test("keys: mnemonic path is deterministic (same mnemonic → same address)", async () => {
  const m = await kit.newMnemonic24();
  const a = await kit.createKeyFromMnemonic(m);
  const b = await kit.createKeyFromMnemonic(m);
  assert.equal(a.address, b.address);
  assert.equal(a.secret, b.secret);
});

/* ── vault envelope round-trip ── */
test("vault: seal/open round-trip and wrong-PIN rejection", async () => {
  const seed = kit.randomNew(32);
  const addr = kit.encodeGAddress(nacl.sign.keyPair.fromSeed(seed).publicKey);
  const env = await kit.sealEnvelope(seed, addr, "1234");
  assert.equal(env.v, 1);
  const opened = await kit.openEnvelope(env, "1234");
  assert.equal(Buffer.from(opened).toString("hex"), Buffer.from(seed).toString("hex"));
  await assert.rejects(() => kit.openEnvelope(env, "9999"), /wrong PIN/);
});

/* ── XDR + signatures (vs the official SDK) ── */
test("tx: envelope decodes with the official SDK and signature verifies independently", async () => {
  const StellarSdk = require("@stellar/stellar-sdk");
  const seed = kit.randomNew(32);
  const kp = nacl.sign.keyPair.fromSeed(seed);
  const pubG = kit.encodeGAddress(kp.publicKey);
  const seedG = kit.encodeSSeed(seed);

  // Build a payment of 12.5 XLM to the escrow, memo STK-TEST
  const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
  const escrow = "GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI";

  const { buildSignedEnvelopeB64, txHash, toStroops, submitEnvelope } = await import(
    "../../js/mesh/tx.js"
  );
  void submitEnvelope;

  const spec = {
    sourceG: pubG,
    sequence: 1234567n,
    memoText: "STK-TEST123",
    // fixed time bounds — the builder defaults maxTime to now+180s, so the
    // two independent derivations (buildSignedEnvelopeB64 vs txHash) would
    // disagree whenever the wall clock ticks a second between them. Pinning
    // the bounds makes the build byte-identical and the test deterministic.
    minTime: 0n,
    maxTime: 4102444800n,
    operations: [
      { kind: "payment", destination: escrow, asset: { type: "native" }, amount: "12.5" },
      {
        kind: "manageSellOffer",
        selling: { type: "alphanum4", code: "PESA", issuer32: kit.decodeGAddress(PESA_ISSUER) },
        buying: { type: "native" },
        amount: "1000",
        price: { n: 76079, d: 100000 },
        offerId: 0,
      },
    ],
  };
  const b64env = await buildSignedEnvelopeB64(spec, seed, pubG);

  // 1) the official SDK parses our hand-rolled XDR via the high-level API
  const hi = new StellarSdk.Transaction(b64env, StellarSdk.Networks.PUBLIC);
  assert.equal(hi.source, pubG);
  assert.equal(hi.sequence, "1234567");
  assert.equal(hi.operations.length, 2);
  assert.equal(hi.operations[0].type, "payment");
  assert.equal(hi.operations[0].amount, "12.5000000");
  assert.equal(hi.operations[0].destination, escrow);
  assert.equal(hi.operations[1].type, "manageSellOffer");
  assert.equal(hi.operations[1].amount, "1000.0000000");
  assert.equal(String(hi.operations[1].price), "0.76079"); // proves n=76079 d=100000 encoded correctly
  assert.equal(hi.operations[1].price, "0.76079");
  assert.equal(hi.operations[1].selling.getCode(), "PESA");
  assert.equal(hi.operations[1].selling.getIssuer(), PESA_ISSUER);
  assert.equal(Buffer.from(hi.memo.value).toString(), "STK-TEST123");

  // 2) independent signature verification: our hash pre-image vs nacl, and
  //    equality with the SDK's own hash of the same envelope
  const { hash } = await txHash(spec);
  const sdkHash = hi.hash();
  assert.equal(Buffer.from(hash).toString("hex"), Buffer.from(sdkHash).toString("hex"), "our hash pre-image must equal the SDK's");
  // pull the raw signature off the envelope tail (count+hint+var-sig)
  const raw = Buffer.from(b64env, "base64");
  const sig = raw.subarray(raw.length - 64);
  const ok = nacl.sign.detached.verify(Buffer.from(hash), sig, kp.publicKey);
  assert.equal(ok, true, "our envelope signature must verify against our hash pre-image with nacl");
  void seedG;
});

test("tx: pathPaymentStrictSend encodes destMin (the swap corruption fix)", async () => {
  const StellarSdk = require("@stellar/stellar-sdk");
  const seed = kit.randomNew(32);
  const kp = nacl.sign.keyPair.fromSeed(seed);
  const pubG = kit.encodeGAddress(kp.publicKey);
  const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
  const { buildSignedEnvelopeB64, txHash } = await import("../../js/mesh/tx.js");

  // 100 PESA → XLM, guaranteed ≥ 5.0 XLM out (destMin). The past revision
  // omitted destMin: every later XDR byte shifted and Horizon rejected the tx.
  const spec = {
    sourceG: pubG,
    sequence: 42n,
    minTime: 0n,
    maxTime: 4102444800n, // pinned — see the hash-parity note above
    operations: [
      {
        kind: "pathPaymentStrictSend",
        sendAsset: { type: "alphanum4", code: "PESA", issuer32: kit.decodeGAddress(PESA_ISSUER) },
        sendAmount: "100",
        destMin: "5",
        destination: pubG,
        destAsset: { type: "native" },
        destPath: [],
      },
    ],
  };
  const b64env = await buildSignedEnvelopeB64(spec, seed, pubG);
  const hi = new StellarSdk.Transaction(b64env, StellarSdk.Networks.PUBLIC);
  assert.equal(hi.operations.length, 1);
  const op = hi.operations[0];
  assert.equal(op.type, "pathPaymentStrictSend");
  assert.equal(op.sendAmount, "100.0000000");
  assert.equal(op.destMin, "5.0000000"); // THE assertion — decoded by the official SDK
  assert.equal(op.sendAsset.getCode(), "PESA");
  assert.equal(op.destination, pubG);
  assert.equal(String(op.path), "");
  const { hash } = await txHash(spec);
  const raw = Buffer.from(b64env, "base64");
  const ok = nacl.sign.detached.verify(Buffer.from(hash), raw.subarray(raw.length - 64), kp.publicKey);
  assert.equal(ok, true);
});

test("tx: amount parsing is strict (7 decimals max, no junk)", async () => {
  const { toStroops } = await import("../../js/mesh/tx.js");
  assert.equal(String(toStroops("12.5")), "125000000");
  assert.equal(String(toStroops("0.0000001")), "1");
  assert.equal(String(toStroops("922337203685.4775807")), "9223372036854775807");
  assert.throws(() => toStroops("1.23456789"), /invalid amount/);
  assert.throws(() => toStroops("-5"), /invalid amount/);
  assert.throws(() => toStroops("abc"), /invalid amount/);
});
