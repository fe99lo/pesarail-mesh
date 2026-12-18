/**
 * vault-bind.test.mjs — the specialized-tester suite for the identity-bound
 * PIN-vault kernel (js/mesh/vault-bind.js).
 *
 * The regression at the heart of this suite (reported by the CEO):
 *   "when an existing wallet address set their key, the program recognized
 *    that environment as a node which created ANOTHER wallet address, so the
 *    PIN to unlock the vault was bounded to an address which is not the
 *    existing one."
 * bindVault() must make that state unreachable: with a linked identity the
 * vault can only ever wrap the key that derives exactly that address.
 *
 * Cross-checked against node:crypto (Ed25519 pub derivation) so the
 * "opened seed derives the ORIGINAL address" claim is independently true.
 *
 * Run: node --test ts/tests/vault-bind.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createPrivateKey, createPublicKey } from "node:crypto";

const require = createRequire(import.meta.url);
const nacl = require("../../js/vendor/nacl-fast.js");
globalThis.nacl = nacl;

const kit = await import("../../js/mesh/wallet-kit.js");
const VB = await import("../../js/mesh/vault-bind.js");

/** Authoritative Ed25519 public key from a 32-byte seed (node:crypto). */
function nodePubFromSeed(seed) {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
  const priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" });
  return new Uint8Array(pub.subarray(pub.length - 32));
}

/** The address a vault seed actually opens — derived independently via node:crypto. */
function addressOfSeed(seed32) {
  const pub = nodePubFromSeed(seed32);
  return kit.encodeGAddress(pub);
}

async function existingUser() {
  const km = kit.createKeyRandom();
  return { addr: km.address, secret: km.secret, seed32: km.seed32 };
}

/* ── classifyInput ── */
test("classify: seed, words, public-by-mistake, blank", () => {
  const km = kit.createKeyRandom();
  assert.equal(VB.classifyInput(km.secret), "seed");
  assert.equal(VB.classifyInput("abandon ability able about above absent absorb abstract absurd abuse access accident"), "words");
  assert.equal(VB.classifyInput("GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M"), "public");
  assert.equal(VB.classifyInput(""), "none");
  assert.equal(VB.classifyInput("   "), "none");
  assert.equal(VB.classifyInput("hello world"), "unknown");
});

/* ── THE regression: existing identity + blank key must NEVER mint a wallet ── */
test("regression: existing address + blank key is refused (no replacement wallet)", async () => {
  const u = await existingUser();
  await assert.rejects(
    () => VB.bindVault({ pin: "1234", input: "", existingAddr: u.addr, allowGenerate: false }),
    (e) => e.code === VB.CODES.NEEDS_SECRET && /already linked/.test(e.message) && /refused/.test(e.message)
  );
});

test("policy: even allowGenerate=true cannot override an existing identity", async () => {
  const u = await existingUser();
  await assert.rejects(
    () => VB.bindVault({ pin: "1234", input: "", existingAddr: u.addr, allowGenerate: true }),
    (e) => e.code === VB.CODES.NEEDS_SECRET
  );
});

test("regression: wrong S… key over an existing identity is refused, both addresses named", async () => {
  const u = await existingUser();
  const other = kit.createKeyRandom();
  await assert.rejects(
    () => VB.bindVault({ pin: "1234", input: other.secret, existingAddr: u.addr }),
    (e) => e.code === VB.CODES.ADDRESS_MISMATCH
  );
  try {
    await VB.bindVault({ pin: "1234", input: other.secret, existingAddr: u.addr });
  } catch (e) {
    assert.ok(e.message.includes(u.addr.slice(0, 10)), "message names the user's identity");
    assert.ok(e.message.includes(other.address.slice(0, 10)), "message names the mismatched address");
    assert.ok(/never bind a different address/.test(e.message));
  }
});

test("regression: pasting a PUBLIC address is refused with a precise note", async () => {
  const u = await existingUser();
  await assert.rejects(
    () => VB.bindVault({ pin: "1234", input: u.addr, existingAddr: u.addr }),
    (e) => e.code === VB.CODES.BAD_INPUT && /PUBLIC address/.test(e.message)
  );
});

/* ── the happy path the user demanded: PIN bound to the EXISTING address ── */
test("e2e: existing user sets PIN with own S… → vault opens the ORIGINAL address", async () => {
  const u = await existingUser();
  const bound = await VB.bindVault({ pin: "4821", input: u.secret, existingAddr: u.addr });
  assert.equal(bound.generated, false);
  assert.equal(bound.address, u.addr, "envelope is bound to the existing address");
  assert.equal(bound.env.address, u.addr);
  // unlock with the PIN → the seed derives (independently) to the SAME address
  const opened = await kit.openEnvelope(bound.env, "4821");
  assert.equal(addressOfSeed(opened), u.addr, "PIN unlock must land on the original address — the exact reported bug");
});

test("e2e: existing user sets PIN with own 24 words → vault opens the ORIGINAL address", async () => {
  const km = await kit.createKeyWithMnemonic(); // mnemonic-derived identity
  const bound = await VB.bindVault({ pin: "9900", input: km.mnemonic, existingAddr: km.address });
  assert.equal(bound.address, km.address);
  const opened = await kit.openEnvelope(bound.env, "9900");
  assert.equal(addressOfSeed(opened), km.address);
});

test("e2e: lowercase / padded S… input normalizes", async () => {
  const u = await existingUser();
  const sloppy = "  " + u.secret.toLowerCase() + "\n";
  const bound = await VB.bindVault({ pin: "1122", input: sloppy, existingAddr: u.addr });
  assert.equal(bound.address, u.addr);
  const opened = await kit.openEnvelope(bound.env, "1122");
  assert.equal(addressOfSeed(opened), u.addr);
});

/* ── brand-new users: the fresh-wallet door stays open ── */
test("new user + blank key + allowGenerate → fresh wallet bound and secret shown once", async () => {
  const bound = await VB.bindVault({ pin: "7777", input: "", existingAddr: "", allowGenerate: true });
  assert.equal(bound.generated, true);
  assert.ok(kit.isGAddress(bound.address));
  assert.ok(/^S[A-Z2-7]{55}$/.test(bound.secret), "generated secret is returned once for backup");
  const opened = await kit.openEnvelope(bound.env, "7777");
  assert.equal(addressOfSeed(opened), bound.address);
});

test("new user + own S… → imports and binds (no generation)", async () => {
  const km = kit.createKeyRandom();
  const bound = await VB.bindVault({ pin: "4444", input: km.secret, existingAddr: "" });
  assert.equal(bound.generated, false);
  assert.equal(bound.address, km.address);
});

test("new user + blank key + allowGenerate=false → refused with guidance", async () => {
  await assert.rejects(
    () => VB.bindVault({ pin: "4444", input: "", existingAddr: "" }),
    (e) => e.code === VB.CODES.NEEDS_SECRET
  );
});

/* ── PIN discipline ── */
test("short PIN refused before any crypto", async () => {
  await assert.rejects(() => VB.bindVault({ pin: "123", input: "x", existingAddr: "" }), (e) => e.code === VB.CODES.BAD_PIN);
  await assert.rejects(() => VB.bindVault({ pin: "", input: "x", existingAddr: "" }), (e) => e.code === VB.CODES.BAD_PIN);
});

test("wrong PIN at unlock: envelope stays sealed, right PIN still opens", async () => {
  const u = await existingUser();
  const bound = await VB.bindVault({ pin: "1357", input: u.secret, existingAddr: u.addr });
  await assert.rejects(() => kit.openEnvelope(bound.env, "0000"), /wrong PIN/);
  const opened = await kit.openEnvelope(bound.env, "1357");
  assert.equal(addressOfSeed(opened), u.addr);
});

/* ── unlock identity cross-check + repair ── */
test("unlock cross-check: match, mismatch, and adopt-when-unlinked", async () => {
  const u = await existingUser();
  const other = kit.createKeyRandom();

  const direct = VB.checkUnlockIdentity(u.addr, u.addr);
  assert.equal(direct.match, true);
  assert.equal(direct.adopted, false);
  assert.equal(direct.kind, "direct");
  const mismatch = VB.checkUnlockIdentity(other.address, u.addr);
  assert.equal(mismatch.match, false);
  assert.equal(mismatch.adopted, false);
  const adopt = VB.checkUnlockIdentity(other.address, "");
  assert.equal(adopt.match, true);
  assert.equal(adopt.adopted, true);
});

test("repair message names both addresses and the fix", async () => {
  const u = await existingUser();
  const other = kit.createKeyRandom();
  const msg = VB.repairMessage(other.address, u.addr);
  assert.ok(msg.includes(other.address.slice(0, 7)));
  assert.ok(msg.includes(u.addr.slice(0, 7)));
  assert.ok(/Reset vault/.test(msg) && /on-chain/.test(msg), "tells the user their funds are untouched");
});

/* ── determinism + tamper resistance of the envelope ── */
test("same key + PIN twice → same address, fresh salt (envelopes differ, both open)", async () => {
  const u = await existingUser();
  const a = await VB.bindVault({ pin: "2468", input: u.secret, existingAddr: u.addr });
  const b = await VB.bindVault({ pin: "2468", input: u.secret, existingAddr: u.addr });
  assert.equal(a.address, b.address);
  assert.notEqual(a.env.salt, b.env.salt, "fresh salt per seal");
  assert.notEqual(a.env.ct, b.env.ct);
  assert.equal(addressOfSeed(await kit.openEnvelope(a.env, "2468")), u.addr);
  assert.equal(addressOfSeed(await kit.openEnvelope(b.env, "2468")), u.addr);
});

test("envelope tampering (address field swapped) breaks the integrity check", async () => {
  const u = await existingUser();
  const bound = await VB.bindVault({ pin: "8642", input: u.secret, existingAddr: u.addr });
  const tampered = { ...bound.env, address: kit.createKeyRandom().address };
  await assert.rejects(() => kit.openEnvelope(tampered, "8642"), /integrity/);
});

test("invalid linked identity refused loudly", async () => {
  await assert.rejects(
    () => VB.bindVault({ pin: "1234", input: "SAAA", existingAddr: "GNOTREAL" }),
    (e) => e.code === VB.CODES.BAD_EXISTING
  );
});

/* ── mnemonic/secret determinism parity with the kit (guard against drift) ── */
test("materialFromInput: same S… and same words → same address every time", async () => {
  const km = await kit.createKeyWithMnemonic();
  const a = await VB.materialFromInput(km.secret);
  const b = await VB.materialFromInput(km.mnemonic);
  assert.equal(a.address, b.address);
  assert.equal(a.address, km.address);
});

/* ══ the desk-era door: generate & save (CEO: "first active addresses did
   not have those secret keys — they must also be onboarded: create a vault,
   generate a secret key and save") ══ */

const DESK_ERA = "GD5ZK47MBLTLWCUARDMO7SXV2IOPJJZE3OYS6NSLBLYGGKQIHCMOIJX3"; // member-wallets roster, real legacy address

test("desk-era door: consent gate — creating before 'I saved my secret key' is refused", async () => {
  await assert.rejects(
    () => VB.createGeneratedVault({ pin: "2468", confirmed: false, successorOf: DESK_ERA }),
    (e) => e.code === VB.CODES.BAD_INPUT && /I saved my secret key/.test(e.message)
  );
});

test("desk-era e2e: generate → save → PIN vault binds the NEW key, successor record ties the ORIGINAL", async () => {
  const bound = await VB.createGeneratedVault({ pin: "2468", confirmed: true, successorOf: DESK_ERA });
  // the vault binds a genuinely new self-custodial address — never the legacy one
  assert.ok(kit.isGAddress(bound.address));
  assert.notEqual(bound.address, DESK_ERA);
  // the shown-once secret independently derives exactly that address (node:crypto)
  const seed = kit.decodeSSeed(bound.secret);
  assert.equal(kit.encodeGAddress(nodePubFromSeed(seed)), bound.address);
  // the PIN opens the envelope to the same address
  assert.equal(addressOfSeed(await kit.openEnvelope(bound.env, "2468")), bound.address);
  assert.notEqual(addressOfSeed(await kit.openEnvelope(bound.env, "2468")), DESK_ERA);
  // wrong PIN stays sealed
  await assert.rejects(() => kit.openEnvelope(bound.env, "0000"));
  // the successor record names both chapters of the identity
  assert.equal(bound.successor.schema, "mesh.successor/v1");
  assert.equal(bound.successor.legacy, DESK_ERA);
  assert.equal(bound.successor.active, bound.address);
  assert.ok(bound.successor.at);
  // unlock cross-check recognizes the pair as ONE identity
  const chk = VB.checkUnlockIdentity(bound.address, DESK_ERA, bound.successor);
  assert.equal(chk.match, true);
  assert.equal(chk.kind, "successor");
  // and without the record it still warns (the page controls storage)
  assert.equal(VB.checkUnlockIdentity(bound.address, DESK_ERA).match, false);
});

test("desk-era door: brand-new user (no successorOf) generates a plain wallet", async () => {
  const bound = await VB.createGeneratedVault({ pin: "2468", confirmed: true, successorOf: null });
  assert.ok(kit.isGAddress(bound.address));
  assert.equal(bound.successor, null);
  assert.equal(VB.checkUnlockIdentity(bound.address, "").adopted, true);
});

test("desk-era door: invalid successorOf is refused before any key is generated", async () => {
  await assert.rejects(
    () => VB.createGeneratedVault({ pin: "2468", confirmed: true, successorOf: "GNOTREAL" }),
    (e) => e.code === VB.CODES.BAD_INPUT && /successorOf/.test(e.message)
  );
});

test("successor record: round trip survives storage, junk never crashes the page", () => {
  const rec = VB.successorRecord(DESK_ERA, "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M");
  const loaded = VB.loadSuccessor(JSON.stringify(rec));
  assert.equal(loaded.legacy, DESK_ERA);
  assert.equal(loaded.active, "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M");
  assert.equal(VB.loadSuccessor(JSON.stringify({ ...rec, schema: "mesh.successor/v9" })), null);
  assert.equal(VB.loadSuccessor("not json at all {"), null);
  assert.equal(VB.loadSuccessor(null), null);
  assert.throws(() => VB.successorRecord("GSHORT", rec.active), /legacy/);
});
