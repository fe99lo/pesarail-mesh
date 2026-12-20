/**
 * assets.js — the rails asset registry (single source of truth).
 *
 * One place for the issuer constants and asset builders every trading leg
 * reads: executor, routing, pools, guardrails, the miniapp, the games.
 * The executor re-exports these unchanged so every existing caller keeps
 * working byte-for-byte.
 *
 *   XLM   native
 *   PESA  growth asset — issuer GCGEH2…R7M7M (locked, 100M supply)
 *   PUSD  the $1/1-KES peg redemption asset — issuer GBP6B…BPZC
 *   USDC  Circle's native Stellar USDC — issuer GA5ZS…KZVN
 *   USDT0 Tether's official Stellar rail (usdt0.to SEP-1) — issuer GATIS…HN6Q
 *         plain "USDT" codes on Stellar are squatters and are refused.
 */

export const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
export const PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC";
export const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
export const USDT0_ISSUER = "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q";
export const STAKE_ESCROW = "GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI";

export const native = () => ({ type: "native" });
export const alphanum = (code, issuer) => {
  if (code.length <= 4) return { type: "alphanum4", code, issuer };
  if (code.length <= 12) return { type: "alphanum12", code, issuer };
  throw new Error("asset code too long (max 12 chars)");
};

export const ASSETS = {
  XLM: { label: "XLM", build: native },
  PESA: { label: "PESA", build: () => alphanum("PESA", PESA_ISSUER) },
  PUSD: { label: "PUSD", build: () => alphanum("PUSD", PUSD_ISSUER) },
  USDC: { label: "USDC", build: () => alphanum("USDC", USDC_ISSUER) },
  USDT: { label: "USDT0", build: () => alphanum("USDT0", USDT0_ISSUER) },
};

/** User-facing code → on-ledger asset. USDT is served by USDT0. */
export function assetForCode(code) {
  const key = String(code || "").trim().toUpperCase();
  if (key === "USDT0") return ASSETS.USDT.build();
  const a = ASSETS[key];
  if (!a) throw new Error(`unknown asset "${code}" — PesaRail moves XLM, PESA, PUSD, USDC and USDT0 (Tether's official rail)`);
  return a.build();
}

/** Normalize a user-facing code (USDT0 → USDT). */
export const normCode = (c) => { const k = String(c || "").trim().toUpperCase(); return k === "USDT0" ? "USDT" : k; };

/** The five rails assets, display order. */
export const RAILS_ASSET_CODES = ["XLM", "PESA", "PUSD", "USDC", "USDT"];
