/**
 * ed25519.ts — typed wrapper around the vendored TweetNaCl (public domain,
 * js/vendor/nacl-fast.js). No hand-rolled curve math lives in the mesh.
 *
 * The ONLY random used anywhere is wallet-kit/random.ts — nacl.randomBytes is
 * never called. Keys come from a 32-byte seed we generate ourselves.
 */

type NaclSign = {
  keyPair: { fromSeed: (seed: Uint8Array) => { publicKey: Uint8Array; secretKey: Uint8Array } };
  detached: (msg: Uint8Array, secretKey: Uint8Array) => Uint8Array;
};

type Nacl = { sign: NaclSign };

declare const self: Record<string, unknown>;

function nacl(): Nacl {
  const g = globalThis as unknown as Record<string, unknown>;
  const n = (typeof self !== "undefined" ? self.nacl : undefined) ?? g.nacl;
  if (!n) {
    throw new Error(
      "nacl-fast.js is not loaded — include <script src=\"/js/vendor/nacl-fast.js\"></script> before the wallet kit (engine code: require it first)."
    );
  }
  return n as unknown as Nacl;
}

/** 32-byte seed → Stellar pair components (raw bytes). */
export function keypairFromSeed(seed: Uint8Array): { pub32: Uint8Array; seed32: Uint8Array } {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const kp = nacl().sign.keyPair.fromSeed(seed);
  return { pub32: kp.publicKey, seed32: seed };
}

/** Detached Ed25519 signature (64 bytes) over msg with a 32-byte seed. */
export function signDetached(msg: Uint8Array, seed: Uint8Array): Uint8Array {
  const kp = nacl().sign.keyPair.fromSeed(seed);
  return nacl().sign.detached(msg, kp.secretKey);
}

/** True when sig verifies over msg for pub (also accepts WebCrypto-verified flows upstream). */
export function verifyDetached(msg: Uint8Array, sig: Uint8Array, pub: Uint8Array): boolean {
  try {
    return nacl().sign.detached.verify(msg, sig, pub);
  } catch {
    return false;
  }
}

/** Expose nacl presence probe for diagnostics. */
export function naclReady(): boolean {
  const g = globalThis as unknown as Record<string, unknown>;
  return Boolean((typeof self !== "undefined" ? self.nacl : undefined) ?? g.nacl);
}
