/**
 * slip10.ts — SLIP-0010 Ed25519 master/child derivation (hardened only).
 * Master: I = HMAC-SHA512(key=b"ed25519 seed", data=seed) → IL=key, IR=chainCode.
 * Child (hardened): I = HMAC-SHA512(key=chainCode, data=0x00||key||ser32(0x80000000|i)).
 * Stellar derivation path (Freighter convention): m/44'/314'/0'.
 */

async function hmacSha512(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as unknown as ArrayBuffer,
    { name: "HMAC", hash: "SHA-512" } as unknown as AlgorithmIdentifier,
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    { name: "HMAC", hash: "SHA-512" } as unknown as AlgorithmIdentifier,
    key,
    data as unknown as ArrayBuffer
  );
  return new Uint8Array(sig);
}

export type Slip10Node = { key: Uint8Array; chainCode: Uint8Array };

export async function slip10Master(seed: Uint8Array): Promise<Slip10Node> {
  const I = await hmacSha512(new TextEncoder().encode("ed25519 seed"), seed);
  return { key: I.slice(0, 32), chainCode: I.slice(32, 64) };
}

export async function slip10ChildHardened(node: Slip10Node, index: number): Promise<Slip10Node> {
  if (index < 0x80000000 || index > 0xffffffff) {
    throw new Error("ed25519 SLIP-0010 supports hardened indexes only");
  }
  const data = new Uint8Array(1 + 32 + 4);
  data[0] = 0;
  data.set(node.key, 1);
  new DataView(data.buffer).setUint32(33, index, false);
  const I = await hmacSha512(node.chainCode, data);
  return { key: I.slice(0, 32), chainCode: I.slice(32, 64) };
}

/** m/44'/314'/0' — the Stellar account 0 seed (BIP-44 coin 314). */
export async function stellarSeedFromBip39Seed(seed64: Uint8Array, account = 0): Promise<Uint8Array> {
  let node = await slip10Master(seed64);
  for (const idx of [44 + 0x80000000, 314 + 0x80000000, account + 0x80000000]) {
    node = await slip10ChildHardened(node, idx);
  }
  return node.key;
}
