/**
 * bip39.ts — BIP-39 mnemonic generate/validate/seed (WebCrypto only, offline).
 * Seed = PBKDF2-HMAC-SHA512(mnemonic NFKD, salt "mnemonic"+passphrase, 2048, 64B).
 * In tests this is cross-checked against Node's authoritative pbkdf2.
 */

import { BIP39_ENGLISH } from "./bip39-wordlist";
import { randomNew, timingSafeEqual } from "./random";

const WORD_INDEX = new Map<string, number>();
BIP39_ENGLISH.forEach((w, i) => WORD_INDEX.set(w, i));

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const d = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return new Uint8Array(d);
}

/** 11-bit index → word (safe: 2048 exactly matches 2^11). */
function indexToWord(i: number): string {
  if (i < 0 || i >= 2048) throw new RangeError("word index out of range");
  return BIP39_ENGLISH[i];
}

/**
 * Mnemonic from entropy (16/20/24/28/32 bytes → 12/15/18/21/24 words).
 * Checksum = first ENT/32 bits of SHA-256(entropy).
 */
export async function mnemonicFromEntropy(entropy: Uint8Array): Promise<string> {
  if (![16, 20, 24, 28, 32].includes(entropy.length)) {
    throw new Error("entropy must be 16, 20, 24, 28 or 32 bytes");
  }
  const hash = await sha256(entropy);
  const csBits = (entropy.length * 8) / 32;
  // bits: entropy bits (11 per word) + checksum bits
  const totalBits = entropy.length * 8 + csBits;
  const bits = new Uint8Array(Math.ceil(totalBits / 8));
  bits.set(entropy, 0);
  // append checksum bits
  let bitPos = entropy.length * 8;
  for (let b = 0; b < csBits; b++) {
    const bit = (hash[0] >> (7 - b)) & 1;
    if (bit) bits[bitPos >> 3] |= 0x80 >> (bitPos & 7);
    bitPos++;
  }
  const words: string[] = [];
  for (let i = 0; i + 11 <= totalBits; i += 11) {
    let idx = 0;
    for (let b = 0; b < 11; b++) {
      const p = i + b;
      idx = (idx << 1) | ((bits[p >> 3] >> (7 - (p & 7))) & 1);
    }
    words.push(indexToWord(idx));
  }
  return words.join(" ");
}

/** Fresh 24-word mnemonic from 256 bits of CSPRNG entropy. */
export async function newMnemonic24(): Promise<string> {
  return mnemonicFromEntropy(randomNew(32));
}

/** Validate a mnemonic: word membership, count, and checksum. */
export async function validateMnemonic(mnemonic: string): Promise<boolean> {
  const words = mnemonic.trim().toLowerCase().split(/\s+/);
  if (![12, 15, 18, 21, 24].includes(words.length)) return false;
  const idx: number[] = [];
  for (const w of words) {
    const i = WORD_INDEX.get(w);
    if (i === undefined) return false;
    idx.push(i);
  }
  const totalBits = words.length * 11;
  const entBits = (totalBits / 33) * 32; // 128→256 bits
  const csBits = totalBits - entBits;
  const bits = new Uint8Array(Math.ceil(totalBits / 8));
  for (let i = 0; i < totalBits; i++) {
    if ((idx[i / 11 | 0] >> (10 - (i % 11))) & 1) bits[i >> 3] |= 0x80 >> (i & 7);
  }
  const entropy = bits.slice(0, entBits / 8);
  const hash = await sha256(entropy);
  let acc = 0;
  for (let b = 0; b < csBits; b++) {
    const p = entBits + b;
    const got = (bits[p >> 3] >> (7 - (p & 7))) & 1;
    const want = (hash[0] >> (7 - b)) & 1;
    acc |= got ^ want;
  }
  return acc === 0;
}

/** BIP-39 seed (64 bytes) via PBKDF2-HMAC-SHA512 — WebCrypto path. */
export async function mnemonicToSeed(mnemonic: string, passphrase = ""): Promise<Uint8Array> {
  const norm = mnemonic.trim().replace(/\s+/g, " ").toLowerCase();
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", enc.encode(norm) as unknown as ArrayBuffer, "PBKDF2", false, ["deriveBits"]);
  const saltBytes = enc.encode("mnemonic" + passphrase);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-512", salt: saltBytes as unknown as ArrayBuffer, iterations: 2048 },
    base,
    512
  );
  return new Uint8Array(bits);
}

export { timingSafeEqual };
