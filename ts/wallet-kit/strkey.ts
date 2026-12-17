/**
 * strkey.ts — Stellar "strkey" encoding: G… public keys, S… seeds, M… muxed.
 * Pure functions, zero dependencies. CRC16-XModem checksum exactly per the
 * Stellar strkey spec (SEP-23 lineage).
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const A5 = new Int8Array(256).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) A5[ALPHABET.charCodeAt(i)] = i;

/** strkey version bytes (<<3): accountId=0x30 'G', seed=0x90 'S', muxed=0x60 'M', hashTx=0x98 'T', hashSigner=0x98 … */
export const VERSION_ACCOUNT = 6 << 3; // 48  -> 'G'
export const VERSION_SEED = 18 << 3; // 144 -> 'S'

export function crc16xmodem(data: Uint8Array, start = 0): number {
  let crc = start;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  return crc;
}

export function base32Encode(data: Uint8Array): string {
  let out = "";
  let bits = 0;
  let acc = 0;
  for (const byte of data) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array {
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of s) {
    const v = A5[ch.charCodeAt(0)];
    if (v < 0) throw new Error(`invalid base32 character: ${JSON.stringify(ch)}`);
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** Encode raw 32-byte payload with a strkey version byte + CRC checksum. */
export function strkeyEncode(version: number, payload: Uint8Array): string {
  const body = new Uint8Array(payload.length + 1);
  body[0] = version;
  body.set(payload, 1);
  const crc = crc16xmodem(body);
  const full = new Uint8Array(body.length + 2);
  full.set(body, 0);
  full[body.length] = crc & 0xff;
  full[body.length + 1] = (crc >>> 8) & 0xff;
  return base32Encode(full);
}

/** Decode + verify a strkey; returns { version, payload }. */
export function strkeyDecode(s: string): { version: number; payload: Uint8Array } {
  const clean = s.trim();
  const full = base32Decode(clean);
  if (full.length < 3) throw new Error("strkey too short");
  const body = full.subarray(0, full.length - 2);
  const crcStored = full[full.length - 2] | (full[full.length - 1] << 8);
  const crcCalc = crc16xmodem(body);
  if (crcStored !== crcCalc) throw new Error("strkey checksum mismatch");
  return { version: body[0], payload: body.slice(1) };
}

const G_RE = /^G[A-Z2-7]{55}$/;
const S_RE = /^S[A-Z2-7]{55}$/;

/** Strict Stellar account id check (G + valid checksum). */
export function isGAddress(s: string): boolean {
  if (!G_RE.test(String(s || "").trim().toUpperCase())) return false;
  try {
    const { version, payload } = strkeyDecode(String(s).trim().toUpperCase());
    return version === VERSION_ACCOUNT && payload.length === 32;
  } catch {
    return false;
  }
}

/** Strict Stellar seed check (S + valid checksum). */
export function isSSeed(s: string): boolean {
  if (!S_RE.test(String(s || "").trim())) return false;
  try {
    const { version, payload } = strkeyDecode(String(s).trim());
    return version === VERSION_SEED && payload.length === 32;
  } catch {
    return false;
  }
}

export function encodeGAddress(pub32: Uint8Array): string {
  return strkeyEncode(VERSION_ACCOUNT, pub32);
}
export function encodeSSeed(seed32: Uint8Array): string {
  return strkeyEncode(VERSION_SEED, seed32);
}
export function decodeGAddress(g: string): Uint8Array {
  const d = strkeyDecode(g.trim().toUpperCase());
  if (d.version !== VERSION_ACCOUNT) throw new Error("not a G-address");
  return d.payload;
}
export function decodeSSeed(s: string): Uint8Array {
  const d = strkeyDecode(s.trim());
  if (d.version !== VERSION_SEED) throw new Error("not an S-seed");
  return d.payload;
}
