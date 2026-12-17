/**
 * random.ts — the one CSPRNG door for every key, nonce and salt in the mesh.
 *
 * Law of this module: no Math.random() ever touches anything secret.
 * The historic bug "Cannot read properties of undefined (reading 'random')"
 * came from pulling a crypto library off a CDN at click-time; when the CDN is
 * blocked (Telegram in-app browser, corporate filters, offline), the import
 * resolves to undefined. This module has ZERO network dependencies and
 * resolves the platform CSPRNG at call time, with layered fallbacks and a
 * loud, explicit failure if none exists — never a silent degrade.
 */

export class NoSecureRandomError extends Error {
  constructor() {
    super(
      "no secure random source in this environment — open the page in a modern browser over HTTPS (or the Telegram in-app browser)"
    );
    this.name = "NoSecureRandomError";
  }
}

interface CryptoLike {
  getRandomValues?: (a: Uint8Array) => Uint8Array;
}

function platformCrypto(): CryptoLike | null {
  // Standard: window.crypto / globalThis.crypto (secure contexts + modern webviews)
  const g = globalThis as unknown as { crypto?: CryptoLike; msCrypto?: CryptoLike };
  if (g.crypto && typeof g.crypto.getRandomValues === "function") return g.crypto;
  // Legacy IE/old Edge webviews
  if (g.msCrypto && typeof g.msCrypto.getRandomValues === "function") return g.msCrypto;
  return null;
}

/** Fill `bytes` with cryptographically secure randomness. Throws NoSecureRandomError if no CSPRNG exists. */
export function randomBytes(bytes: Uint8Array): Uint8Array {
  const c = platformCrypto();
  if (!c || typeof c.getRandomValues !== "function") throw new NoSecureRandomError();
  // getRandomValues caps at 65536 bytes per call; chunk large requests.
  for (let off = 0; off < bytes.length; off += 65536) {
    c.getRandomValues(bytes.subarray(off, Math.min(off + 65536, bytes.length)));
  }
  return bytes;
}

/** Convenience: n fresh random bytes. */
export function randomNew(n: number): Uint8Array {
  return randomBytes(new Uint8Array(n));
}

/**
 * Uniform integer in [0, max) using rejection sampling — no modulo bias.
 * Nothing in the mesh may call Math.random() for security-relevant choices.
 */
export function randomInt(max: number): number {
  if (!(max > 0 && max <= 0xffffffff)) throw new RangeError("max out of range");
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    randomBytes(new Uint8Array(buf.buffer));
    if (buf[0] < limit) return buf[0] % max;
  }
}

/** Constant-time equality — for comparing secrets/hashes in guards. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
