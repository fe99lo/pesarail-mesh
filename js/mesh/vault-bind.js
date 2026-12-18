/**
 * vault-bind.js — the identity-bound PIN-vault kernel for the PesaRail mesh.
 *
 * THE RULE, ENFORCED IN CODE (not just in manuals):
 *   The vault unlocks the user's ORIGINAL address — never a replacement.
 *
 * A linked address is already unique in the node the user interacts from
 * (MESH_NODE_SPEC §10). So when an identity (a linked G… address) exists in
 * the environment, creating a PIN vault REQUIRES key material that derives
 * exactly that address — the S… secret or the 24 words. A vault can never
 * mint a replacement address over an existing identity. Fresh-address
 * generation is allowed ONLY when the environment has no linked identity
 * (a genuinely new arrival), or on the wallet page's explicit create path.
 *
 * Environment-neutral by design: the miniapp, the website wallet page, the
 * telegram-app and the node test suite all share this one module. It has no
 * DOM, no localStorage, no network — storage stays with the calling page;
 * only the kit's crypto primitives are used (PBKDF2-SHA256 310k rounds →
 * AES-256-GCM envelope). That is what keeps the unlock experience in sync
 * from the Telegram leg to the website: one kernel, same rule everywhere.
 *
 * Failure alternatives covered here (every failure has a door):
 *   - existing identity + blank key      → refused with exact guidance
 *   - existing identity + wrong key      → refused, both addresses named
 *   - existing identity + G… pasted      → refused with "that is public" note
 *   - no identity + blank key            → fresh wallet allowed (explicit)
 *   - wrong PIN at unlock                → envelope stays sealed, retry
 *   - vault bound to the wrong address   → checkUnlockIdentity() flags it,
 *                                          the page offers Reset + re-bind
 */

import {
  isGAddress,
  isSSeed,
  validateMnemonic,
  createKeyFromSecret,
  createKeyFromMnemonic,
  createKeyRandom,
  sealEnvelope,
} from "./wallet-kit.js";

export class VaultBindError extends Error {
  /** @param {string} code one of CODES */
  constructor(code, message) {
    super(message);
    this.name = "VaultBindError";
    this.code = code;
  }
}

export const CODES = {
  NEEDS_SECRET: "VAULT_BIND_NEEDS_SECRET",
  ADDRESS_MISMATCH: "VAULT_BIND_ADDRESS_MISMATCH",
  BAD_PIN: "VAULT_BIND_BAD_PIN",
  BAD_INPUT: "VAULT_BIND_BAD_INPUT",
  BAD_EXISTING: "VAULT_BIND_BAD_EXISTING",
};

/** Short human form of an address: Gabc123…xyz789 */
export function shortAddr(a) {
  const s = String(a || "").trim();
  return s.length > 14 ? s.slice(0, 7) + "…" + s.slice(-6) : s;
}

/**
 * What kind of key material is in the box?
 *  - "seed"  → an S… secret key (checksum validated later by the kit)
 *  - "words" → a BIP-39 phrase (12/15/18/21/24 words)
 *  - "public"→ a G… address pasted by mistake (public — cannot wrap a vault)
 *  - "none"  → blank
 */
export function classifyInput(input) {
  const v = String(input || "").trim();
  if (!v) return "none";
  if (/^S[A-Z2-7]{55}$/i.test(v)) return "seed";
  if (/^G[A-Z2-7]{55}$/i.test(v)) return "public";
  const words = v.split(/\s+/).filter(Boolean);
  if ([12, 15, 18, 21, 24].includes(words.length)) return "words";
  return "unknown";
}

/** Derive KeyMaterial from whatever the user provided (S… or 24 words). */
export async function materialFromInput(input) {
  const v = String(input || "").trim();
  // strkeys are base32-uppercase; normalize case+padding so a sloppy paste
  // (lowercase S…, stray spaces/newlines) still onboards the original wallet
  const up = v.toUpperCase();
  if (isSSeed(up)) return createKeyFromSecret(up);
  const words = v.split(/\s+/).filter(Boolean).join(" ");
  return createKeyFromMnemonic(words, "");
}

/**
 * Create a PIN-vault envelope under the identity rule.
 *
 * @param {object} args
 * @param {string} args.pin          the PIN (≥ 4 chars) — never leaves the device
 * @param {string} [args.input]      S… secret, 24 words, or blank
 * @param {string} [args.existingAddr] the linked identity (G…) when the
 *        environment already knows the user's address; "" for new arrivals
 * @param {boolean} [args.allowGenerate] permit a fresh wallet when no
 *        identity exists (ignored — refused — when an identity exists)
 * @returns {Promise<{env:object, address:string, origin:string,
 *                    mnemonic?:string, secret:string, generated:boolean}>}
 *   `env` is the sealed envelope (caller stores it); `secret` is the
 *   show-once secret for the generated case only.
 */
export async function bindVault({ pin, input, existingAddr, allowGenerate = false }) {
  if (typeof pin !== "string" || pin.length < 4) {
    throw new VaultBindError(CODES.BAD_PIN, "choose a PIN of at least 4 characters — it encrypts the key on this device");
  }
  const existing = String(existingAddr || "").trim().toUpperCase();
  if (existing && !isGAddress(existing)) {
    throw new VaultBindError(CODES.BAD_EXISTING, "the linked identity in this environment is not a valid Stellar address — /link G… again first");
  }
  const kind = classifyInput(input);

  if (existing) {
    // ── identity-first: the vault MUST wrap the key of the EXISTING address ──
    if (kind === "none") {
      throw new VaultBindError(
        CODES.NEEDS_SECRET,
        `Your wallet ${shortAddr(existing)} is already linked in this environment. To create the PIN vault for YOUR ORIGINAL address, paste its S… secret or its 24 words. Leaving the key blank would mint a different address — refused.`
      );
    }
    if (kind === "public") {
      throw new VaultBindError(
        CODES.BAD_INPUT,
        `${shortAddr(input)} is a PUBLIC address — the vault needs the SECRET key (starts with S…) or your 24 words. The public address alone cannot encrypt a vault.`
      );
    }
    if (kind === "unknown") {
      throw new VaultBindError(
        CODES.BAD_INPUT,
        "That does not look like an S… secret key or a 12/24-word phrase. The secret starts with S and is 56 characters; the words are space-separated."
      );
    }
    const km = await materialFromInput(input);
    if (km.address !== existing) {
      throw new VaultBindError(
        CODES.ADDRESS_MISMATCH,
        `The key you provided opens ${shortAddr(km.address)} (${km.address.slice(0, 10)}…${km.address.slice(-6)}), not your wallet ${shortAddr(existing)} (${existing.slice(0, 10)}…${existing.slice(-6)}). A vault may never bind a different address over an existing identity. Find YOUR S… secret — wallet page → Restore from backup — or paste your own 24 words.`
      );
    }
    const env = await sealEnvelope(km.seed32, existing, pin);
    return { env, address: existing, origin: km.origin, mnemonic: km.mnemonic, secret: km.secret, generated: false };
  }

  // ── no linked identity: a genuinely new arrival ──
  if (kind === "public") {
    throw new VaultBindError(
      CODES.BAD_INPUT,
      `${shortAddr(input)} is a PUBLIC address — the vault needs the SECRET key (starts with S…) or your 24 words.`
    );
  }
  if (kind === "unknown") {
    throw new VaultBindError(CODES.BAD_INPUT, "That does not look like an S… secret key or a 12/24-word phrase.");
  }
  if (kind === "none") {
    if (!allowGenerate) {
      throw new VaultBindError(CODES.NEEDS_SECRET, "paste your S… secret or your 24 words to wrap — or enable generation for a brand-new wallet");
    }
    const km = createKeyRandom();
    const env = await sealEnvelope(km.seed32, km.address, pin);
    return { env, address: km.address, origin: "random", secret: km.secret, generated: true };
  }
  const km = await materialFromInput(input);
  const env = await sealEnvelope(km.seed32, km.address, pin);
  return { env, address: km.address, origin: km.origin, mnemonic: km.mnemonic, secret: km.secret, generated: false };
}

/**
 * After unlock: does the vault's address agree with the environment's linked
 * identity? When nothing is linked, the vault key may adopt (match: true,
 * adopted: true). When an identity exists and differs, the page must warn
 * and offer Reset + re-bind — never silently switch the user's identity.
 */
export function checkUnlockIdentity(openedAddr, existingAddr) {
  const opened = String(openedAddr || "").trim().toUpperCase();
  const existing = String(existingAddr || "").trim().toUpperCase();
  if (!existing) return { match: true, adopted: true, openedAddr: opened, existingAddr: "" };
  return { match: opened === existing, adopted: false, openedAddr: opened, existingAddr: existing };
}

/** The exact repair text for a vault that holds the wrong address. */
export function repairMessage(openedAddr, existingAddr) {
  return (
    `This device's vault holds ${shortAddr(openedAddr)} — not your linked wallet ${shortAddr(existingAddr)}. ` +
    `Nothing on-chain is affected: your dashboard stays ${shortAddr(existingAddr)} and the desk lane keeps working. ` +
    `To fix the vault: tap "Reset vault" (clears this device's envelope only), then create it again with YOUR S… secret or 24 words so it unlocks ${shortAddr(existingAddr)}.`
  );
}

/** Validate a mnemonic string (thin wrapper so pages need not import the kit for this). */
export async function inputIsMnemonic(input) {
  const kind = classifyInput(input);
  if (kind !== "words") return false;
  return validateMnemonic(String(input || "").trim().split(/\s+/).join(" "));
}
