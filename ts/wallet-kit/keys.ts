/**
 * keys.ts — the single place where Stellar key material is composed:
 *  - from a fresh CSPRNG seed (instant wallet)
 *  - from a 24-word BIP-39 mnemonic (SLIP-0010 m/44'/314'/0')
 *  - from an existing S… seed string (import)
 * Every path returns the same neutral shape; the raw seed never leaves the
 * call frame except explicitly through `.secret`.
 */

import { keypairFromSeed } from "./ed25519";
import { encodeGAddress, encodeSSeed, decodeSSeed, isSSeed } from "./strkey";
import { mnemonicFromEntropy, mnemonicToSeed, newMnemonic24, validateMnemonic } from "./bip39";
import { stellarSeedFromBip39Seed } from "./slip10";
import { randomNew } from "./random";

export interface KeyMaterial {
  /** Public address, G… (share freely). */
  address: string;
  /** Secret seed, S… (shown once; vault/backup path is the safe home). */
  secret: string;
  /** Raw 32-byte seed — for in-session signing only. */
  seed32: Uint8Array;
  /** How this material was produced. */
  origin: "random" | "mnemonic" | "imported";
  /** The mnemonic, when origin === "mnemonic". */
  mnemonic?: string;
}

/** Instant wallet: 32 CSPRNG bytes as the Ed25519 seed. */
export function createKeyRandom(): KeyMaterial {
  const seed32 = randomNew(32);
  const { pub32 } = keypairFromSeed(seed32);
  return { address: encodeGAddress(pub32), secret: encodeSSeed(seed32), seed32, origin: "random" };
}

/** Full 24-word wallet: entropy → mnemonic → SLIP-0010 → Stellar seed. */
export async function createKeyWithMnemonic(): Promise<KeyMaterial> {
  const mnemonic = await newMnemonic24();
  return createKeyFromMnemonic(mnemonic);
}

/** Recompute the Stellar seed from a mnemonic the user typed. */
export async function createKeyFromMnemonic(mnemonic: string, passphrase = ""): Promise<KeyMaterial> {
  if (!(await validateMnemonic(mnemonic))) throw new Error("not a valid BIP-39 mnemonic");
  const seed64 = await mnemonicToSeed(mnemonic, passphrase);
  const seed32 = await stellarSeedFromBip39Seed(seed64, 0);
  const { pub32 } = keypairFromSeed(seed32);
  return { address: encodeGAddress(pub32), secret: encodeSSeed(seed32), seed32, origin: "mnemonic", mnemonic: mnemonic.trim().replace(/\s+/g, " ").toLowerCase() };
}

/** New mnemonic derived from a given entropy (used by backup-restore flows/tests). */
export async function mnemonicFromSeedBytes(entropy: Uint8Array): Promise<string> {
  return mnemonicFromEntropy(entropy);
}

/** Import an existing S… seed. */
export function createKeyFromSecret(secret: string): KeyMaterial {
  if (!isSSeed(secret)) throw new Error("not a valid Stellar secret key (S…) format");
  const seed32 = decodeSSeed(secret);
  const { pub32 } = keypairFromSeed(seed32);
  return { address: encodeGAddress(pub32), secret: encodeSSeed(seed32), seed32, origin: "imported" };
}
