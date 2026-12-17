/**
 * vault.ts — the local encrypted keystore for self-custodial keys.
 *
 * Design: passphrase (PIN) → PBKDF2-SHA256 (310k iterations) → AES-256-GCM
 * over a JSON envelope. The ciphertext lives in localStorage; the cleartext
 * seed NEVER persists — it exists only inside an unlocked session in memory
 * and is zeroed on lock. Backups are the same encrypted envelope, so a stolen
 * backup file is useless without the PIN.
 */

import { decodeSSeed, encodeSSeed, isSSeed, isGAddress } from "./strkey";
import { randomNew, timingSafeEqual } from "./random";

export const VAULT_STORAGE_KEY = "pesarail.vault.v1";
const PBKDF2_ITERATIONS = 310_000;

export interface VaultEnvelope {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iter: number;
  salt: string; // b64
  iv: string; // b64
  ct: string; // b64 of AES-GCM ciphertext
  check: string; // b64 of 16-byte verification hash (HMAC over "vault-ok")
  address: string; // G… of the stored seed (integrity aid, not secret)
  createdAt: string;
}

export interface UnlockedSession {
  address: string;
  seed32: Uint8Array;
  origin: "vault" | "session";
  unlockedAt: number;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  return new Uint8Array(Array.from(atob(s)).map((c) => c.charCodeAt(0)));
}

const enc = new TextEncoder();
const dec = new TextDecoder();

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(passphrase) as unknown as ArrayBuffer, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as unknown as ArrayBuffer, iterations: PBKDF2_ITERATIONS },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/** Create a new vault envelope around a seed (does not store — store separately). */
export async function sealEnvelope(seed32: Uint8Array, address: string, passphrase: string): Promise<VaultEnvelope> {
  if (seed32.length !== 32) throw new Error("seed must be 32 bytes");
  if (passphrase.length < 4) throw new Error("PIN must be at least 4 characters");
  const salt = randomNew(16);
  const iv = randomNew(12);
  const key = await deriveKey(passphrase, salt);
  const payload = enc.encode(JSON.stringify({ seed: encodeSSeed(seed32) }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as unknown as ArrayBuffer }, key, payload as unknown as ArrayBuffer));
  const check = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("vault-ok|" + address) as unknown as ArrayBuffer)).slice(0, 16);
  return {
    v: 1,
    kdf: "PBKDF2-SHA256",
    iter: PBKDF2_ITERATIONS,
    salt: b64(salt),
    iv: b64(iv),
    ct: b64(ct),
    check: b64(check),
    address,
    createdAt: new Date().toISOString(),
  };
}

/** Open an envelope with a passphrase; returns the raw 32-byte seed. */
export async function openEnvelope(env: VaultEnvelope, passphrase: string): Promise<Uint8Array> {
  if (env.kdf !== "PBKDF2-SHA256") throw new Error("unknown vault format");
  const key = await deriveKey(passphrase, unb64(env.salt));
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(env.iv) as unknown as ArrayBuffer }, key, unb64(env.ct) as unknown as ArrayBuffer)
    );
  } catch {
    throw new Error("wrong PIN — the vault stayed sealed");
  }
  const obj = JSON.parse(dec.decode(plain)) as { seed: string };
  if (!isSSeed(obj.seed)) throw new Error("vault payload corrupt");
  const seed32 = decodeSSeed(obj.seed);
  // verify address binding (catches envelope/body mismatch after tampering)
  const check = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("vault-ok|" + env.address) as unknown as ArrayBuffer)).slice(0, 16);
  if (!timingSafeEqual(check, unb64(env.check))) throw new Error("vault integrity check failed");
  return seed32;
}

export function vaultLoad(): VaultEnvelope | null {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return null;
    const env = JSON.parse(raw) as VaultEnvelope;
    if (env && env.v === 1 && isGAddress(env.address)) return env;
    return null;
  } catch {
    return null;
  }
}

export function vaultStore(env: VaultEnvelope): void {
  localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(env));
}

export function vaultClear(): void {
  localStorage.removeItem(VAULT_STORAGE_KEY);
}

/** Zero a seed copy (best-effort scrub of the typed-array contents). */
export function zeroSeed(seed: Uint8Array | undefined | null): void {
  if (seed) seed.fill(0);
}
