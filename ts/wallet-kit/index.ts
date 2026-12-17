/**
 * index.ts — the mesh wallet kit barrel: one import surface for pages.
 * Pages load: /js/vendor/nacl-fast.js then /js/mesh/wallet-kit.js
 */

export { randomNew, randomBytes, randomInt, timingSafeEqual, NoSecureRandomError } from "./random";
export { encodeGAddress, encodeSSeed, decodeGAddress, decodeSSeed, isGAddress, isSSeed, strkeyEncode, strkeyDecode } from "./strkey";
export { keypairFromSeed, signDetached, verifyDetached, naclReady } from "./ed25519";
export { newMnemonic24, mnemonicFromEntropy, validateMnemonic, mnemonicToSeed } from "./bip39";
export { stellarSeedFromBip39Seed } from "./slip10";
export { createKeyRandom, createKeyWithMnemonic, createKeyFromMnemonic, createKeyFromSecret, type KeyMaterial } from "./keys";
export { sealEnvelope, openEnvelope, vaultLoad, vaultStore, vaultClear, zeroSeed, VAULT_STORAGE_KEY, type VaultEnvelope } from "./vault";
export { backupDownload, backupGoogleDrive, backupGmail, backupCopy, backupParse, backupPayload, BACKUP_FILENAME, type DriveConfig } from "./backup";
