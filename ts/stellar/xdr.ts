/**
 * xdr.ts — the minimal XDR writer for the Stellar operations the mesh needs.
 * Big-endian, 4-byte padded — exactly the subset used by tx.ts. Round-trip
 * cross-validated against @stellar/stellar-sdk's decoder in the test suite
 * (dev-only dependency; nothing here ships a dependency).
 */

export class XdrWriter {
  private buf = new Uint8Array(512);
  private len = 0;

  private ensure(n: number): void {
    if (this.len + n > this.buf.length) {
      let cap = this.buf.length;
      while (cap < this.len + n) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
  }

  uint32(v: number): this {
    this.ensure(4);
    new DataView(this.buf.buffer).setUint32(this.len, v >>> 0, false);
    this.len += 4;
    return this;
  }

  int64(v: bigint): this {
    this.ensure(8);
    new DataView(this.buf.buffer).setBigInt64(this.len, v, false);
    this.len += 8;
    return this;
  }

  uint64(v: bigint): this {
    this.ensure(8);
    new DataView(this.buf.buffer).setBigUint64(this.len, v, false);
    this.len += 8;
    return this;
  }

  bool(v: boolean): this {
    return this.uint32(v ? 1 : 0);
  }

  opaqueFixed(bytes: Uint8Array): this {
    // Fixed-length field: padded to multiple of 4, no length prefix.
    this.ensure(bytes.length + 3);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
    return this.opaquePad(bytes.length);
  }

  opaqueVar(bytes: Uint8Array): this {
    this.ensure(4 + bytes.length + 3);
    this.uint32(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
    return this.opaquePad(bytes.length);
  }

  private opaquePad(written: number): this {
    const pad = (4 - (written % 4)) % 4;
    for (let i = 0; i < pad; i++) {
      this.ensure(1);
      this.buf[this.len++] = 0;
    }
    return this;
  }

  string(s: string, maxBytes?: number): this {
    const bytes = new TextEncoder().encode(s);
    if (maxBytes !== undefined && bytes.length > maxBytes) {
      throw new Error(`string exceeds ${maxBytes} bytes`);
    }
    return this.opaqueVar(bytes);
  }

  /** Raw bytes appended verbatim (for nested pre-encoded unions). */
  raw(bytes: Uint8Array): this {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
    return this;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export const ENVELOPE_TYPE_TX = 2;
export const OP_CREATE_ACCOUNT = 0;
export const OP_PAYMENT = 1;
export const OP_PATH_PAYMENT_STRICT_RECEIVE = 2;
export const OP_MANAGE_SELL_OFFER = 3;
export const OP_CHANGE_TRUST = 6;
export const OP_MANAGE_BUY_OFFER = 12;
export const OP_PATH_PAYMENT_STRICT_SEND = 13;
export const OP_BEGIN_SPONSORING_FUTURE_RESERVES = 16;
export const OP_END_SPONSORING_FUTURE_RESERVES = 17;
export const OP_LIQUIDITY_POOL_DEPOSIT = 22;
export const OP_LIQUIDITY_POOL_WITHDRAW = 23;
export const MEMO_NONE = 0;
export const MEMO_TEXT = 1;

/** Asset: native | alphanum4 | alphanum12 | pool share (issuer = 32 raw
 *  bytes; pool share = CONSTANT_PRODUCT union + the 32-byte pool id). */
export type AssetSpec =
  | { type: "native" }
  | { type: "alphanum4"; code: string; issuer32: Uint8Array }
  | { type: "alphanum12"; code: string; issuer32: Uint8Array }
  | { type: "poolShare"; poolIdHex: string };

export function writeAsset(w: XdrWriter, a: AssetSpec): void {
  if (a.type === "native") {
    w.uint32(0);
    return;
  }
  if (a.type === "poolShare") {
    // TrustlineAsset: LIQUIDITY_POOL_SHARE_POOL (3) → LiquidityPoolType
    // CONSTANT_PRODUCT (0) → PoolID (opaque[32])
    w.uint32(3).uint32(0).opaqueFixed(poolIdBytes(a.poolIdHex));
    return;
  }
  const codeBytes = new TextEncoder().encode(a.code);
  if (a.type === "alphanum4") {
    if (codeBytes.length > 4) throw new Error("alphanum4 code too long");
    const padded = new Uint8Array(4);
    padded.set(codeBytes);
    // issuer is an AccountID union: 0x00 + 32 raw bytes
    w.uint32(1).opaqueFixed(padded).raw(accountIdBytes(encodeG(a.issuer32)));
  } else {
    if (codeBytes.length > 12) throw new Error("alphanum12 code too long");
    const padded = new Uint8Array(12);
    padded.set(codeBytes);
    w.uint32(2).opaqueFixed(padded).raw(accountIdBytes(encodeG(a.issuer32)));
  }
}

/** Minimal local encode — avoid circular import with wallet-kit strkey. */
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function encodeG(raw32: Uint8Array): string {
  const body = new Uint8Array(33);
  body[0] = 6 << 3;
  body.set(raw32, 1);
  let crc = 0;
  for (const b of body) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  const full = new Uint8Array(35);
  full.set(body, 0);
  full[33] = crc & 0xff;
  full[34] = (crc >>> 8) & 0xff;
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const byte of full) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(acc >>> bits) & 31];
    }
  }
  return out;
}

export function native(): AssetSpec {
  return { type: "native" };
}
export function credit(code: string, issuerG: string): AssetSpec {
  const issuer32 = b32To32(issuerG);
  const n = new TextEncoder().encode(code).length;
  return n <= 4 ? { type: "alphanum4", code, issuer32 } : { type: "alphanum12", code, issuer32 };
}

/** Decode a G… address to raw 32 bytes without pulling strkey (engine parity). */
export function b32To32(g: string): Uint8Array {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = g.trim().toUpperCase();
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error(`bad strkey char ${JSON.stringify(ch)}`);
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  const bytes = new Uint8Array(out);
  // verify checksum (CRC16-XModem)
  const body = bytes.subarray(0, bytes.length - 2);
  const crcStored = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  let crc = 0;
  for (const b of body) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  if (crc !== crcStored) throw new Error("strkey checksum failed: " + g.slice(0, 8));
  return body.slice(1); // drop version byte
}

/** AccountID union (0x00 + 32 bytes). */
export function accountIdBytes(g: string): Uint8Array {
  const w = new XdrWriter();
  w.uint32(0).opaqueFixed(b32To32(g));
  return w.finish();
}

/** PoolID from its canonical 64-hex-char form — exactly 32 bytes. */
export function poolIdBytes(poolIdHex: string): Uint8Array {
  const hex = String(poolIdHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("pool id must be 64 hex chars (sha256 of the pool parameters)");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
