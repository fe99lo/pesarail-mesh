/**
 * stellar-keys.mjs — Node mirror of the browser wallet kit's key derivation.
 *
 * WHY (CEO directive): "add a new command feature in the telegram chatbot
 * create a wallet … nothing should change how wallets are created, it is
 * only we are tapping customers from where they are." So the bot derives
 * keys with the EXACT algorithm the app uses (js/mesh/wallet-kit.js):
 *
 *   32-byte entropy → BIP-39 24-word mnemonic (SHA-256 checksum)
 *   → PBKDF2-HMAC-SHA512(mnemonic, "mnemonic"+passphrase, 2048, 64 bytes)
 *   → SLIP-0010 ed25519 master + m/44'/314'/0'  (314 = Stellar coin type)
 *   → ed25519 keypair → strkey encode: G… (public, ver 0x30) / S… (seed, ver 0x90)
 *
 * Same list, same path, same encoding — a wallet created in the bot restores
 * identically on the wallet page (paste the 24 words or the S… key).
 *
 * Zero dependencies: node:crypto only. Node ≥ 18 (runners ship 20/22).
 */

import { readFileSync } from "node:fs";
import { createHash, pbkdf2Sync, createHmac, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const WORDS = JSON.parse(readFileSync(fileURLToPath(new URL("./bip39-english.json", import.meta.url)), "utf8"));
if (!Array.isArray(WORDS) || WORDS.length !== 2048) throw new Error("bip39-english.json must hold the 2048-word list");

/* ---------------- base32 + strkey (CRC16-XModem, same as the kit) -------- */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function crc16xmodem(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  return crc;
}

/** strkey encode: version byte + payload + CRC16 (little-endian) → base32. */
export function strkeyEncode(versionByte, payload) {
  const body = Buffer.concat([Buffer.from([versionByte]), Buffer.from(payload)]);
  const crc = crc16xmodem(body);
  const full = Buffer.concat([body, Buffer.from([crc & 0xff, (crc >>> 8) & 0xff])]);
  let bits = 0, acc = 0, out = "";
  for (const b of full) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(acc >>> bits) & 31]; }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

/** strkey decode → { version, payload } — checksum-verified. */
export function strkeyDecode(s) {
  const clean = String(s || "").trim();
  let bits = 0, acc = 0; const out = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error(`invalid base32 character: ${JSON.stringify(ch)}`);
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  const bytes = Buffer.from(out);
  if (bytes.length < 3) throw new Error("strkey too short");
  const body = bytes.subarray(0, bytes.length - 2);
  const stored = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  if (crc16xmodem(body) !== stored) throw new Error("strkey checksum failed");
  return { version: body[0], payload: new Uint8Array(body.subarray(1)) };
}

export const G_VERSION = 0x30; // ed25519 public key   → "G…"
export const S_VERSION = 0x90; // ed25519 secret seed  → "S…"
export function encodeGAddress(pub32) { return strkeyEncode(G_VERSION, pub32); }
export function encodeSSeed(seed32) { return strkeyEncode(S_VERSION, seed32); }
export function decodeSSeed(s) {
  const { version, payload } = strkeyDecode(s);
  if (version !== S_VERSION) throw new Error("not an S-seed");
  return new Uint8Array(payload);
}
export function isGAddress(s) {
  try { const { version, payload } = strkeyDecode(s); return version === G_VERSION && payload.length === 32; }
  catch { return false; }
}
export function isSSeed(s) {
  try { const { version, payload } = strkeyDecode(s); return version === S_VERSION && payload.length === 32; }
  catch { return false; }
}

/* ---------------- ed25519 via node:crypto (nacl parity) ------------------ */

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** ed25519 keypair from a 32-byte seed — the same bytes nacl uses. */
export function keypairFromSeed(seed32) {
  if (!(seed32 instanceof Uint8Array) || seed32.length !== 32) throw new Error("seed must be 32 bytes");
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed32)]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(priv).export({ type: "spki", format: "der" });
  const pub32 = spki.subarray(spki.length - 32); // last 32 bytes of SPKI = raw ed25519 public key
  return { pub32: new Uint8Array(pub32), seed32: new Uint8Array(seed32) };
}

/* ---------------- BIP-39 (same as the kit's mnemonicFromEntropy) --------- */

export function mnemonicFromEntropy(entropy) {
  if (![16, 20, 24, 28, 32].includes(entropy.length)) throw new Error("entropy must be 16, 20, 24, 28 or 32 bytes");
  const hash = createHash("sha256").update(entropy).digest();
  const csBits = entropy.length * 8 / 32;
  const totalBits = entropy.length * 8 + csBits;
  const bits = new Uint8Array(Math.ceil(totalBits / 8));
  bits.set(entropy, 0);
  let pos = entropy.length * 8;
  for (let i = 0; i < csBits; i++) {
    if ((hash[0] >> (7 - i)) & 1) bits[pos >> 3] |= 128 >> (pos & 7);
    pos++;
  }
  const words = [];
  for (let i = 0; i + 11 <= totalBits; i += 11) {
    let idx = 0;
    for (let j = 0; j < 11; j++) {
      const p = i + j;
      idx = (idx << 1) | ((bits[p >> 3] >> (7 - (p & 7))) & 1);
    }
    words.push(WORDS[idx]);
  }
  return words.join(" ");
}

export function validateMnemonic(mnemonic) {
  const words = String(mnemonic || "").trim().toLowerCase().split(/\s+/);
  if (![12, 15, 18, 21, 24].includes(words.length)) return false;
  const idx = [];
  for (const w of words) {
    const i = WORDS.indexOf(w);
    if (i < 0) return false;
    idx.push(i);
  }
  const totalBits = words.length * 11;
  const entBits = totalBits / 33 * 32;
  const bits = new Uint8Array(Math.ceil(totalBits / 8));
  for (let i = 0; i < totalBits; i++) {
    if ((idx[i / 11 | 0] >> (10 - i % 11)) & 1) bits[i >> 3] |= 128 >> (i & 7);
  }
  const entropy = bits.subarray(0, entBits / 8);
  const hash = createHash("sha256").update(entropy).digest();
  let acc = 0;
  for (let i = 0; i < totalBits - entBits; i++) {
    const p = entBits + i;
    acc |= ((bits[p >> 3] >> (7 - (p & 7))) & 1) ^ ((hash[0] >> (7 - i)) & 1);
  }
  return acc === 0;
}

/** PBKDF2-HMAC-SHA512 — identical parameters to the kit (2048, "mnemonic"+pp, 512 bits). */
export function mnemonicToSeed(mnemonic, passphrase = "") {
  const norm = String(mnemonic || "").trim().replace(/\s+/g, " ").toLowerCase();
  return new Uint8Array(pbkdf2Sync(Buffer.from(norm), Buffer.from("mnemonic" + passphrase), 2048, 64, "sha512"));
}

/* ---------------- SLIP-0010 ed25519 (master + hardened path) -------------- */

function slipMaster(seed) {
  const mac = createHmac("sha512", Buffer.from("ed25519 seed")).update(Buffer.from(seed)).digest();
  return { key: mac.subarray(0, 32), chainCode: mac.subarray(32, 64) };
}
function slipChild(node, index) {
  if (index < 0x80000000 || index > 0xffffffff) throw new Error("ed25519 SLIP-0010 supports hardened indexes only");
  const data = Buffer.alloc(37);
  data[0] = 0;
  Buffer.from(node.key).copy(data, 1);
  data.writeUInt32BE(index, 33);
  const mac = createHmac("sha512", Buffer.from(node.chainCode)).update(data).digest();
  return { key: mac.subarray(0, 32), chainCode: mac.subarray(32, 64) };
}

/** m/44'/314'/0' — the Stellar derivation path, exactly as the kit derives. */
export function stellarSeedFromBip39Seed(bip39Seed, account = 0) {
  let node = slipMaster(bip39Seed);
  for (const i of [2147483692, 2147483962, account + 2147483648]) node = slipChild(node, i); // 44', 314', account'
  return new Uint8Array(node.key);
}

/* ---------------- the two creation doors (kit-parity shapes) -------------- */

/** Random wallet — mirrors the kit's createKeyRandom() shape. */
export function createKeyRandom() {
  const seed32 = new Uint8Array(randomBytes(32));
  const { pub32 } = keypairFromSeed(seed32);
  return { address: encodeGAddress(pub32), secret: encodeSSeed(seed32), seed32, origin: "random" };
}

/** Mnemonic wallet — mirrors the kit's createKeyWithMnemonic() shape. */
export function createKeyWithMnemonic() {
  const entropy = new Uint8Array(randomBytes(32));
  const mnemonic = mnemonicFromEntropy(entropy);
  return createKeyFromMnemonic(mnemonic);
}

/** Derive from (validated) 24 words — mirrors the kit's createKeyFromMnemonic(). */
export function createKeyFromMnemonic(mnemonic, passphrase = "") {
  if (!validateMnemonic(mnemonic)) throw new Error("not a valid BIP-39 mnemonic");
  const bip39Seed = mnemonicToSeed(mnemonic, passphrase);
  const seed32 = stellarSeedFromBip39Seed(bip39Seed);
  const { pub32 } = keypairFromSeed(seed32);
  return {
    address: encodeGAddress(pub32),
    secret: encodeSSeed(seed32),
    seed32,
    origin: "mnemonic",
    mnemonic: String(mnemonic).trim().replace(/\s+/g, " ").toLowerCase(),
  };
}

/** Derive from an S… key (restore-in-chat helper) — mirrors the kit's createKeyFromSecret(). */
export function createKeyFromSecret(secret) {
  const seed32 = decodeSSeed(secret);
  const { pub32 } = keypairFromSeed(seed32);
  return { address: encodeGAddress(pub32), secret: encodeSSeed(seed32), seed32, origin: "imported" };
}

/** Full self-check used by the relay before any wallet is shown to a user. */
export function selfTest() {
  const w = createKeyWithMnemonic();
  if (!validateMnemonic(w.mnemonic)) throw new Error("selftest: mnemonic failed validation");
  if (!isGAddress(w.address)) throw new Error("selftest: address failed strkey check");
  if (!isSSeed(w.secret)) throw new Error("selftest: secret failed strkey check");
  const re = createKeyFromSecret(w.secret);
  if (re.address !== w.address) throw new Error("selftest: S→G round-trip mismatch");
  const re2 = createKeyFromMnemonic(w.mnemonic);
  if (re2.address !== w.address || re2.secret !== w.secret) throw new Error("selftest: mnemonic→key round-trip mismatch");
  const r = createKeyRandom();
  if (!isGAddress(r.address) || r.origin !== "random") throw new Error("selftest: random creation failed");
  return true;
}
