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
 *   - desk-era wallet, no secret to paste → createGeneratedVault(): the
 *                                          EXPLICIT generate-and-save door
 *                                          (consent-gated, secret shown once,
 *                                          successor record keeps the
 *                                          original visible and linked)
 *   - no identity + blank key            → fresh wallet allowed (explicit)
 *   - wrong PIN at unlock                → envelope stays sealed, retry
 *   - vault bound to the wrong address   → checkUnlockIdentity() flags it,
 *                                          the page offers Reset + re-bind
 *
 * THE DESK-ERA DOOR (why it exists): the first active addresses were created
 * by the desk in the bot era — the secret key was never shown to the user, so
 * there is nothing to paste and a PIN vault can never unlock that address
 * cryptographically. Refusing them forever is not onboarding. So this kernel
 * provides the honest alternative: generate a FRESH keypair now, make the
 * user save the shown-once secret (hard consent gate — confirmed:false is
 * refused), seal it in the PIN vault, and record a successor record
 * (mesh.successor/v1) that ties the new ACTIVE address to the legacy one.
 * Nothing on-chain is touched: the legacy wallet stays intact and readable,
 * the desk lane still serves it, and /link re-points the chat to the active
 * address so one identity follows the user across every environment.
 *
 * THE RECOVERY DOOR (the honest migration, added 2026-12): the successor
 * door above still mints a new address — the CEO's directive is that old-era
 * accounts "must be migrated and interact with the system as new wallet
 * address users", i.e. they receive THE SECRET KEY OF THEIR ORIGINAL ADDRESS.
 * The desk-era seeds live in platform layered custody (keylayer.ts), so the
 * server can hand the user their ORIGINAL S… key — shown once — after
 * Telegram-signature verification (initData HMAC, the same gate as every
 * /api/telegram-app/* route). recoverLegacySecret() fetches it; the page
 * then seals it with bindVault({ input: secret, existingAddr }) so the PIN
 * vault unlocks the SAME address. No new address, no successor record.
 * Every failure code maps to a page-side fallback (successor door, desk lane).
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
  NO_TELEGRAM: "VAULT_BIND_NO_TELEGRAM",
  RECOVERY_UNAVAILABLE: "VAULT_BIND_RECOVERY_UNAVAILABLE",
};

/** The desk (Render monolith) that holds the layered-custody desk-era seeds. */
export const DESK_API_BASE = "https://pesarail-web-n1rj.onrender.com";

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
 *
 * Successor-aware: when the environment's identity is the LEGACY desk-era
 * address and the vault holds its recorded ACTIVE successor, that is a match
 * (kind: "successor") — one identity, two chapters. Any other pair mismatches.
 *
 * @param {string} openedAddr   address the opened vault derives
 * @param {string} existingAddr the linked identity (G…), "" when none
 * @param {{legacy:string, active:string}|null} [successor] stored
 *        mesh.successor/v1 record (loadSuccessor()), when the page has one
 */
export function checkUnlockIdentity(openedAddr, existingAddr, successor = null) {
  const opened = String(openedAddr || "").trim().toUpperCase();
  const existing = String(existingAddr || "").trim().toUpperCase();
  if (!existing) return { match: true, adopted: true, openedAddr: opened, existingAddr: "", kind: "adopt" };
  if (successor && successor.legacy === existing && successor.active === opened) {
    return { match: true, adopted: false, openedAddr: opened, existingAddr: existing, kind: "successor" };
  }
  return { match: opened === existing, adopted: false, openedAddr: opened, existingAddr: existing, kind: "direct" };
}

/** The exact repair text for a vault that holds the wrong address. */
export function repairMessage(openedAddr, existingAddr) {
  return (
    `This device's vault holds ${shortAddr(openedAddr)} — not your linked wallet ${shortAddr(existingAddr)}. ` +
    `Nothing on-chain is affected: your dashboard stays ${shortAddr(existingAddr)} and the desk lane keeps working. ` +
    `To fix the vault: tap "Reset vault" (clears this device's envelope only), then create it again with YOUR S… secret or 24 words — or, if your wallet is a desk-era one you never held a secret for, use "Generate & save new key".`
  );
}

/* ---------------- the desk-era door: generate & save ----------------
   For addresses created by the desk in the bot era: the user never received
   an S… key, so "paste your secret" is impossible. This path onboards them
   with a NEW self-custodial key, under three hard rules:
   1. CONSENT GATE — `confirmed` must be true: the page shows the secret
      first and only enables creation after the user confirms saving it.
   2. THE ORIGINAL IS NEVER TOUCHED — no funds move; a successor record
      (mesh.successor/v1) names legacy + active so dashboards and unlocks
      recognize both as one identity.
   3. EXPLICIT, NEVER SILENT — the pages show the new address and the
      /link command that re-points the chat to it; nothing happens in the
      background. A blank-key submit through bindVault() stays refused. */

export const SUCCESSOR_SCHEMA = "mesh.successor/v1";

/** Build the successor record tying a legacy desk-era address to the new active one. */
export function successorRecord(legacyAddr, activeAddr) {
  const legacy = String(legacyAddr || "").trim().toUpperCase();
  const active = String(activeAddr || "").trim().toUpperCase();
  if (!isGAddress(legacy)) throw new VaultBindError(CODES.BAD_INPUT, "successor record needs the valid legacy address (G + 56)");
  if (!isGAddress(active)) throw new VaultBindError(CODES.BAD_INPUT, "successor record needs the valid active address (G + 56)");
  return { schema: SUCCESSOR_SCHEMA, legacy, active, at: new Date().toISOString() };
}

/**
 * Parse a stored successor record (localStorage value or parsed object).
 * Returns the record when valid, null otherwise — pages never crash on junk.
 */
export function loadSuccessor(raw) {
  try {
    const r = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!r || r.schema !== SUCCESSOR_SCHEMA) return null;
    const clean = successorRecord(r.legacy, r.active);
    return { legacy: clean.legacy, active: clean.active, at: String(r.at || "") };
  } catch {
    return null;
  }
}

/**
 * The desk-era onboarding: generate a fresh keypair and seal it in a PIN
 * vault, with the consent gate enforced in code.
 *
 * @param {object} args
 * @param {string} args.pin          the PIN (≥ 4 chars) — never leaves the device
 * @param {boolean} args.confirmed   true ONLY after the page showed the secret
 *        and the user confirmed saving it (shown-once disclosure)
 * @param {string|null} [args.successorOf] the legacy desk-era address this
 *        new wallet succeeds (null for a plain brand-new wallet)
 * @returns {Promise<{env:object, address:string, secret:string,
 *                    generated:true, successor:object|null}>}
 */
export async function createGeneratedVault({ pin, confirmed = false, successorOf = null }) {
  if (!confirmed) {
    throw new VaultBindError(
      CODES.BAD_INPUT,
      "save your new secret key first, then confirm it — tick \"I saved my secret key\" before creating the vault. The secret is shown once and cannot be recovered."
    );
  }
  if (typeof pin !== "string" || pin.length < 4) {
    throw new VaultBindError(CODES.BAD_PIN, "choose a PIN of at least 4 characters — it encrypts the key on this device");
  }
  if (successorOf && !isGAddress(String(successorOf).trim().toUpperCase())) {
    throw new VaultBindError(CODES.BAD_INPUT, "successorOf must be a valid Stellar address (G + 56) — the desk-era wallet this new wallet succeeds");
  }
  const km = createKeyRandom();
  const env = await sealEnvelope(km.seed32, km.address, pin);
  return {
    env,
    address: km.address,
    secret: km.secret,
    generated: true,
    successor: successorOf ? successorRecord(successorOf, km.address) : null,
  };
}

/** Validate a mnemonic string (thin wrapper so pages need not import the kit for this). */
export async function inputIsMnemonic(input) {
  const kind = classifyInput(input);
  if (kind !== "words") return false;
  return validateMnemonic(String(input || "").trim().split(/\s+/).join(" "));
}

/* ---------------- the recovery door: the ORIGINAL key, shown once ----------------
   Fetches the desk-era wallet's ORIGINAL S… secret from the desk (Render
   monolith) under Telegram-signature proof. The page then seals it with
   bindVault({ pin, input: secret, existingAddr: <address> }) so the PIN
   vault unlocks the user's ORIGINAL address — never a new one.

   @param {object} args
   @param {string} [args.initData] raw window.Telegram.WebApp.initData — the
          server verifies Telegram's HMAC; when blank the request cannot be
          proven, so it is refused BEFORE any network round-trip.
   @param {string} [args.apiBase] desk base URL (defaults to DESK_API_BASE)
   @param {number} [args.timeoutMs] fetch timeout (default 20000 — Render
          cold starts can be slow; a stuck request must never hang the page)
   @returns {Promise<{address:string, secret:string, label?:string}>}
   Throws VaultBindError with:
     - NO_TELEGRAM           → no initData proof available (open inside Telegram)
     - RECOVERY_UNAVAILABLE  → server said this wallet's original seed cannot
       be re-shown (no_member / no_wallet / no_seed / unlock_failed /
       derivation / rate_limited / auth / server) — the message carries the
       server's user-facing text and `serverReason` carries the machine code. */
export async function recoverLegacySecret({ initData, apiBase = DESK_API_BASE, timeoutMs = 20000 } = {}) {
  const data = String(initData || "").trim();
  if (!data) {
    throw new VaultBindError(
      CODES.NO_TELEGRAM,
      "Key recovery needs Telegram's signature — open this page from the PesaRail app inside Telegram once (the key of your original wallet is released only to the verified account owner). From a plain browser, use 'Generate & save new key' instead, or ask the desk."
    );
  }
  let res;
  try {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      res = await fetch(String(apiBase).replace(/\/+$/, "") + "/api/telegram-app/legacy-secret", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": data },
        body: JSON.stringify({ at: new Date().toISOString() }),
        signal: ctrl ? ctrl.signal : undefined,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (e) {
    throw new VaultBindError(
      CODES.RECOVERY_UNAVAILABLE,
      "Could not reach the desk to recover your original key" +
        (e && e.name === "AbortError" ? " (timed out — the desk may be waking up; try again in a minute)" : " (network error)") +
        ". Your wallet on-chain is safe either way. Try again, or use 'Generate & save new key'."
    );
  }
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok || !body || !body.ok) {
    const reason = (body && body.reason) || "server";
    const text = (body && body.error) ||
      (res.status === 401
        ? "Telegram's signature was rejected — reopen this page from inside the Telegram app and try again."
        : "The desk refused the recovery request (" + res.status + ").");
    const err = new VaultBindError(CODES.RECOVERY_UNAVAILABLE, text);
    err.serverReason = reason;
    throw err;
  }
  const address = String(body.address || "").trim().toUpperCase();
  const secret = String(body.secret || "").trim().toUpperCase();
  if (!isGAddress(address) || !isSSeed(secret)) {
    throw new VaultBindError(CODES.RECOVERY_UNAVAILABLE, "The desk returned malformed key material — the recovery was aborted. Nothing was bound. Try again, or use 'Generate & save new key'.");
  }
  return { address, secret, label: body.label || undefined };
}
