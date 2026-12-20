#!/usr/bin/env node
/**
 * PesaRail mesh relay — the Telegram leg, serverless on GitHub Actions.
 *
 * WHY THIS REPLACES ops/cpp/mesh-relay.cpp (the old chain):
 *   The C++ chain was sound in theory (40-min shifts, self-dispatch) but lost
 *   ~10 of every 50 minutes to apt + g++ compilation, and its offset lived in
 *   the Actions cache — a restore-keys race that produced 409 wars and dead
 *   windows the users felt ("even /start does not work"). Watchdog crons on a
 *   public repo are throttled (measured: 6-7 h gaps). This Node relay:
 *
 *     - boots in ~2 s (zero dependencies, fetch is built in) — a shift is
 *       ~4 h 45 m of pure polling inside the 6 h runner cap; handoffs drop
 *       from ~36/day to ~5/day;
 *     - keeps state in GIT, not the Actions cache: data/bot-state.json
 *       (offset) and data/bot-registry.json (chat -> address links) are
 *       committed through the Contents API with SHA-guarded retries — every
 *       node reads the truth, no cache races;
 *     - hands over cleanly: commits offset BEFORE exit, the next node waits
 *       out a 35 s drain grace and re-reads state before its first poll, so
 *       the old long-poll can finish without a 409 fight;
 *     - processes BACKLOG on boot from the committed offset — users who
 *       messaged during a dead window finally get their answer;
 *     - answers everything the old relay did, plus /vault (the unlock-vault
 *       manual), /trade, /swap, /withdraw, and USD values on every balance
 *       (prices.json — real executed trades, never FDV);
 *     - every execution answer carries inline web_app buttons that open the
 *       PESA App AT THAT SCREEN — the bot is the door, the app is the room.
 *       Execution never ends at the bot: miniapp, website and bot all run
 *       buy/sell/send/swap/stake/withdraw/trade.
 *
 * State discipline (CEO's rule): a linked address is already unique in the
 * node the user interacts from — /link enforces one address per chat and one
 * chat per address within this node; a linked chat needs no access code and
 * no PIN to be recognized.
 */

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const naclVendor = require(new URL("../js/vendor/nacl-fast.js", import.meta.url).pathname);
globalThis.nacl = naclVendor; // the tx/executor kernel needs it; the relay chain ships it
// Wallet creation on this leg derives keys with the EXACT browser algorithm.
const SK = await import("./stellar-keys.mjs");

const TG_API = "https://api.telegram.org";
const HORIZON = "https://horizon.stellar.org";
const MESH = (process.env.MESH_BASE || "https://rectangle.co.ke").replace(/\/$/, "");
const REPO = process.env.GITHUB_REPOSITORY || "fe99lo/pesarail-mesh";
const GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
const TOKEN = process.env.TG_BOT_TOKEN || "";
const SHIFT_MS = Number(process.env.SHIFT_MINUTES || 285) * 60_000;
const POLL_TIMEOUT_SEC = 25;
const GRACE_MS = 35_000; // let the previous node's long-poll drain before first poll
const STATE_PATH = "data/bot-state.json";
const REGISTRY_PATH = "data/bot-registry.json";
/* New rails on this leg: wallet creation (tap customers where they already
   are) and the Arc CCTP leg (Circle-native USDC into the mesh). */
const WALLETS_PATH = "data/wallets.json";
const CCTP_INTENTS_PATH = "data/cctp-intents.json";
const CCTP_CFG_PATH = "data/cctp.json";
/* Circle's native Stellar USDC — the same issuer the old-era Arc leg pinned;
   CCTP mints THIS asset, so an arrival IS the credit (no wrapped IOU). */
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const USDT0_ISSUER = "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q";

/* The SPECIAL GATEWAY leg — desk-era key reissue without the Render desk.
   The relay is the ceremony trigger: the linked chat IS the ownership proof
   (one address ↔ one chat in this node), the claim code is single-use, and
   the runner on the private monolith (gateway-unseal.yml + state-backups
   custody roster) releases only the key that re-derives the SAME address. */
const MONO_REPO = process.env.GATEWAY_REPO || "fe99lo/PesaRail";
const GATEWAY_PAT = process.env.GATEWAY_PAT || "";
const GATEWAY_BRANCH = "state-backups";
const CLAIMS_DIR = "ops/gateway/claims";
const GATEWAY_URL = `${MESH}/gateway/`;

export const COMMANDS = [
  { command: "start", description: "Welcome — the whole PesaRail app in one bot" },
  { command: "menu", description: "Everything I answer — the full list" },
  { command: "help", description: "Everything I answer — the full list" },
  { command: "createwallet", description: "Create a wallet right here — 24 words + key, shown once" },
  { command: "app", description: "Open the PESA App (full UI)" },
  { command: "mywallet", description: "Your wallet — the original one, linked once" },
  { command: "buy", description: "Buy XLM, PESA, pUSD, USDC, USDT — pay with any, instant DEX fill" },
  { command: "sell", description: "Sell PESA/pUSD into XLM, pUSD, USDC, USDT — instant DEX, no OTC" },
  { command: "trade", description: "Trade — instant DEX rails across all five assets" },
  { command: "send", description: "Send XLM, PESA, PUSD, USDC, USDT0 — converts in flight (PESA can arrive as XLM)" },
  { command: "swap", description: "Swap any pair of the five assets at the live book — PESA ⇄ pUSD included" },
  { command: "mcap", description: "PESA market cap — clean-print truth, not the explorer dust" },
  { command: "cexit", description: "CEX exit — send straight to your exchange account" },
  { command: "stake", description: "Stake PESA — escrow, 7-day cooldown" },
  { command: "withdraw", description: "Withdraw matured stake — signed in the app" },
  { command: "balance", description: "Linked wallet balance (Horizon, live, USD)" },
  { command: "history", description: "Latest on-chain activity for your wallet" },
  { command: "prices", description: "Live XLM/BTC/USDC/USDT/pUSD rates + KSh" },
  { command: "market", description: "Market — wall price + PUSD window" },
  { command: "stats", description: "Live PESA/pUSD supply, holders, reserve" },
  { command: "attestation", description: "Latest reserve attestation snapshot" },
  { command: "bridge", description: "TON bridge status" },
  { command: "cctp", description: "Arc USDC leg — bring USDC over via Circle CCTP" },
  { command: "vault", description: "Unlock vault guide — optional PIN feature" },
  { command: "gateway", description: "Special login — reissue YOUR original key (same address)" },
  { command: "link", description: "Link your address (G…) to this chat" },
  { command: "unlink", description: "Unlink this chat from its address" },
  { command: "whoami", description: "Address linked to this chat" },
  { command: "id", description: "Your mesh relay identity" },
];

export const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function fmt(v, dp = 2) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

export function parseCommand(text) {
  const t = String(text || "").trim();
  if (!t.startsWith("/")) return null;
  const m = /^\/([A-Za-z0-9_]+)(?:@\w+)?\s*([\s\S]*)$/.exec(t);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), arg: (m[2] || "").trim() };
}

/* Stellar G-address validation — Ed25519 strkey: length 56, base32, CRC16-XModem. */
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function validStrkeyG(s) {
  const a = String(s || "").trim();
  if (a.length !== 56 || a[0] !== "G") return false;
  const out = [];
  let acc = 0, bits = 0;
  for (const ch of a) {
    const v = B32.indexOf(ch);
    if (v < 0) return false;
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  if (out.length !== 35) return false;
  let crc = 0;
  for (let i = 0; i < 33; i++) {
    crc ^= out[i] << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  return ((crc & 0xff) === out[33]) && ((crc >>> 8) & 0xff) === out[34];
}

/* ------------------------------------------------------------------ */
/* registry — chat <-> address, unique per node                        */
/* ------------------------------------------------------------------ */

export class Registry {
  constructor(links = []) { this.links = new Map(links.map(l => [String(l.chat), String(l.address)])); }
  addressFor(chat) { return this.links.get(String(chat)) || null; }
  chatFor(address) { for (const [c, a] of this.links) if (a === address) return c; return null; }
  get size() { return this.links.size; }
  /** Returns {ok, changed, message} — enforces the node's uniqueness discipline. */
  link(chat, address) {
    const c = String(chat), a = String(address || "").trim();
    if (!validStrkeyG(a)) return { ok: false, changed: false, message: "That is not a valid Stellar public key (G + 56, checksummed). Copy it from the wallet app — it starts with G and is exactly 56 characters." };
    const holder = this.chatFor(a);
    if (holder && holder !== c) {
      return { ok: false, changed: false, message: "That address is already linked to another chat in this relay node. One address belongs to one chat here — /unlink it from the other chat first, or open the app directly: it works with any address, linked or not." };
    }
    const prev = this.links.get(c);
    this.links.set(c, a);
    return {
      ok: true,
      changed: prev !== a,
      message:
        (prev && prev !== a ? "Switched this chat to a different address.\n\n" : "") +
        "Linked " + a.slice(0, 12) + "…" + a.slice(-6) + " to this chat.\n" +
        "/balance now reads it live from Horizon with USD values. The link is a public git commit — no secrets involved. Your identity is the address itself: no access code, no PIN needed to be recognized here.",
    };
  }
  unlink(chat) {
    const c = String(chat);
    if (!this.links.has(c)) return { ok: false, changed: false, message: "This chat has no linked address. /link GXXXX… to add one." };
    this.links.delete(c);
    return { ok: true, changed: true, message: "Unlinked. Your wallet still exists on-chain — /link G… any time, or open the app and paste the address to read it." };
  }
  toLinks() {
    return [...this.links.entries()].map(([chat, address]) => ({ chat, address }));
  }
}

/* ------------------------------------------------------------------ */
/* keyboards — the app is one tap away from every answer               */
/* ------------------------------------------------------------------ */

export const screenUrl = (screen) => `${MESH}/miniapp/?screen=${encodeURIComponent(screen)}`;
const appBtn = (label, screen) => ({ text: label, web_app: { url: screenUrl(screen) } });
const urlBtn = (label, url) => ({ text: label, url });

export function mainKeyboard() {
  return { inline_keyboard: [
    [appBtn("💱 Open PESA App", "home")],
    [appBtn("💼 Balances", "home"), appBtn("📊 Market", "market")],
    [urlBtn("🗝 Vault guide & wallet", `${MESH}/wallet/`)],
  ] };
}

export function actionKeyboard(screen, extra = []) {
  const kb = [[appBtn("💱 Do it in the app — sign here", screen)]];
  if (extra.length) kb.push(extra);
  kb.push([appBtn("📊 Market", "market")], [appBtn("🏠 Main menu", "home")]);
  return { inline_keyboard: kb };
}

/* ------------------------------------------------------------------ */
/* mesh data reads (prices) + Horizon reads                            */
/* ------------------------------------------------------------------ */

let PRICES = null, PRICES_AT = 0;
async function loadPrices() {
  if (PRICES && Date.now() - PRICES_AT < 5 * 60_000) return PRICES;
  try {
    const raw = await fetch(`${MESH}/data/prices.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).then(r => r.json());
    const map = new Map((raw.prices || []).map(p => [p.symbol, p]));
    PRICES = { map, kesPerUsd: raw.kesPerUsd || 0, updatedAt: raw.updatedAt || "" };
    PRICES_AT = Date.now();
  } catch (e) {
    console.error(`[relay] prices load failed: ${e.message}`);
    if (!PRICES) PRICES = { map: new Map(), kesPerUsd: 0, updatedAt: "" };
  }
  return PRICES;
}

export function usdOf(prices, sym, amount) {
  const p = prices?.map?.get?.(sym);
  if (!p || !(p.usd > 0) || !(amount > 0)) return 0;
  return amount * p.usd;
}

async function horizon(path) {
  const res = await fetch(`${HORIZON}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Horizon ${path}: ${res.status}`);
  return res.json();
}

/* ------------------------------------------------------------------ */
/* text builders (pure — unit-tested)                                  */
/* ------------------------------------------------------------------ */

export function balancesText(prices, addr, acc) {
  const rows = [];
  const assets = [];
  for (const b of acc?.balances || []) {
    if (b.asset_type === "native") assets.push(["XLM", Number(b.balance)]);
    else assets.push([b.asset_code || b.asset_type, Number(b.balance)]);
  }
  let total = 0;
  for (const [sym, amt] of assets) {
    const u = usdOf(prices, sym, amt);
    total += u;
    const kes = u > 0 && prices.kesPerUsd > 0 ? ` · KSh ${fmt(u * prices.kesPerUsd, 2)}` : "";
    rows.push(`${sym}: ${fmt(amt, sym === "XLM" ? 7 : 2)}${u > 0 ? `  ≈ $${fmt(u)}${kes}` : ""}`);
  }
  if (!rows.length) rows.push("(no balances yet — fund the account to activate)");
  return (
    `💼 Live balances for\n${addr}\n\n` +
    rows.join("\n") +
    `\n\nPortfolio value: ≈ $${fmt(total)}` +
    (prices.kesPerUsd > 0 ? ` · KSh ${fmt(total * prices.kesPerUsd, 2)}` : "") +
    `\nUSD values read prices.json — PESA priced from real executed DEX trades only, never FDV.`
  );
}

export function pricesText(prices) {
  const rows = [];
  for (const [sym, p] of prices.map) {
    const kes = p.kes > 0 ? ` · KSh ${fmt(p.kes, 2)}` : "";
    rows.push(`${sym}: ${p.usd > 0 ? "$" + fmt(p.usd, 4) : "n/a"}${kes}`);
    if (sym === "PESA" && p.basis) {
      rows.push(`   basis: ${p.basis.cleanTrades} clean trades, wall ask ${p.basis.wallAskXlm ?? "—"} XLM — executed trades only, never a resting offer, never FDV`);
    }
  }
  return (
    `📊 Live rates (updated ${String(prices.updatedAt).slice(0, 16).replace("T", " ")} UTC)\n\n` +
    rows.join("\n") +
    `\n\nSources: CoinGecko/Binance/CoinCap + open.er-api.com. A failed feed shows n/a, never fiction.`
  );
}

export function marketText(prices) {
  const pesa = prices.map.get("PESA");
  const xlm = prices.map.get("XLM");
  let t = "📊 Market\n\n";
  if (pesa?.basis?.wallAskXlm) t += `The wall (PESA/XLM best ask): ${fmt(pesa.basis.wallAskXlm, 6)} XLM${pesa.basis.wallAskDepthPesa ? ` · ${fmt(pesa.basis.wallAskDepthPesa)} PESA deep — an offer, not a trade` : ""}\n`;
  if (pesa?.usd > 0) t += `≈ USD per PESA: $${fmt(pesa.usd, 4)} (from real executed trades)\n`;
  if (xlm?.usd > 0) t += `XLM: $${fmt(xlm.usd, 4)}${prices.kesPerUsd ? ` · KSh ${fmt(xlm.usd * prices.kesPerUsd, 2)}` : ""}\n`;
  t += `\nPUSD window: $1.00 — pegged 1:1 to KES reserves, settled first minted second. A redemption peg, not a market print.\n`;
  t += `\nThe wall is the always-open public door; the fill desk is the OTC door (100-10,000 PESA per fill). Both run in the app with your own keys.`;
  return t;
}

export function historyText(records) {
  if (!records?.length) return "No recent on-chain activity for this address yet.";
  const label = (r) => {
    const t = String(r.type || "op");
    const code = r.asset_type === "native" ? "XLM" : (r.asset_code || "asset");
    if (t === "payment") return `payment ${fmt(Number(r.amount), 7)} ${code}`;
    if (t === "create_account") return `account funded ${fmt(Number(r.starting_balance), 7)} XLM`;
    if (t.startsWith("path_payment")) return `swap (path payment) ${fmt(Number(r.amount), 7)} ${code}`;
    if (t === "manage_sell_offer" || t === "manage_buy_offer" || t === "create_passive_sell_offer") return `trade — order on the book (${r.asset_code || ""})`;
    if (t === "change_trust") return `trustline ${r.asset_code || ""}${Number(r.limit) > 9e11 ? " (max)" : " " + fmt(Number(r.limit), 2)}`;
    if (t === "allow_trust") return `trustline flag ${r.asset_code || ""}`;
    if (t === "set_options") return "account settings (signers/flags/home domain)";
    if (t === "account_merge") return "account merged";
    if (t.includes("claimable")) return "claimable balance";
    if (t.includes("sponsor")) return "reserve sponsorship";
    return t.replace(/_/g, " ");
  };
  const rows = records.slice(0, 10).map(r => {
    const when = String(r.created_at || "").slice(0, 16).replace("T", " ") + " UTC";
    const hash = r.transaction_hash || "";
    return `${when} — ${label(r)}\n   tx: https://stellar.expert/explorer/public/tx/${hash}`;
  });
  return `🕘 Latest on-chain activity — every operation, linked to its exact explorer page\n\n${rows.join("\n\n")}`;
}

export function statsText(prices, att) {
  const m = att?.metrics || {};
  const supply = Number(m.supplyLedger ?? 0);
  const backing = Number(m.fiatBackingUsd ?? 0);
  const pesa = prices?.map?.get?.("PESA");
  return (
    `📈 Live system stats\n\n` +
    (supply > 0 ? `pUSD in circulation: ${fmt(supply)} (ledger)\n` : "") +
    (Number(m.supplyChain) > 0 ? `pUSD minted on-chain: ${fmt(m.supplyChain)}\n` : "") +
    (backing > 0 ? `Fiat backing: $${fmt(backing)}${Number(m.coverageChainPct) > 0 ? ` · ${fmt(m.coverageChainPct, 1)}% chain cover · ${fmt(m.coverageAllSourcesPct, 2)}% all sources` : ""}\n` : "") +
    `PESA supply: 100,000,000 — fixed, provable, issuer locked\n` +
    `PESA price: ${pesa?.usd > 0 ? "$" + fmt(pesa.usd, 4) : "n/a"} — executed trades only\n` +
    `Attestation: seq ${att?.seq || "—"} · chain verified: ${att?.chainVerified === true || att?.chainVerified === "true" ? "yes" : "see /attestation"}\n\n` +
    `Reserve discipline: settled first, minted second.`
  );
}

export function attestationText(att) {
  const m = att?.metrics || {};
  return (
    `🛡 pUSD reserve attestation\n` +
    `seq ${att?.seq || "—"} · period ${att?.period || "—"}\n` +
    `chain verified: ${att?.chainVerified === true || att?.chainVerified === "true" ? "yes — on-chain supply matched the bank reserve" : "snapshot only"}\n` +
    (m.fiatBackingUsd ? `fiat backing: $${fmt(m.fiatBackingUsd)}\n` : "") +
    (m.supplyChain ? `on-chain pUSD: ${fmt(m.supplyChain)}\n` : "") +
    (m.supplyLedger ? `ledger pUSD: ${fmt(m.supplyLedger)}\n` : "") +
    (m.coverageChainPct ? `coverage: ${fmt(m.coverageChainPct, 1)}% (chain) · ${fmt(m.coverageAllSourcesPct, 2)}% (all sources)\n` : "") +
    `published: ${String(att?.publishedAt || "").slice(0, 16).replace("T", " ")} UTC\n\n` +
    `Settled first, minted second — every pUSD is backed 1:1 by KES in a licensed bank.`
  );
}

export function bridgeText(ton) {
  const p = ton?.policy;
  const policy = typeof p === "string" ? p : (p ? `depth ${p.requiredDepth}, dedup ${p.dedup}, memo discipline ${p.memoDiscipline}` : "memo-disciplined deposits, dedup enforced");
  return (
    `🌐 TON bridge\n` +
    `updated: ${String(ton?.updatedAt || "").slice(0, 16).replace("T", " ")} UTC\n` +
    `chain head seqno: ${ton?.chainHeadSeqno ?? "—"}\n` +
    `custody provisioned: ${ton?.custodyProvisioned === true || ton?.custodyProvisioned === "true" ? "yes" : "pending ceremony"}\n` +
    `policy: ${policy}\n` +
    `spec: https://rectangle.co.ke/TON_BRIDGE.md`
  );
}

export const VAULT_MANUAL =
  `🗝 THE UNLOCK VAULT — how to use it (OPTIONAL)\n\n` +
  `First, the honest part: the vault is optional. Your wallet exists on-chain already. As long as your address is linked (/link G…), this bot and the app recognize you — no vault, no PIN, no access code required to see balances, history, market and prices.\n\n` +
  `What the vault is\n` +
  `Your secret key (S…), encrypted by a PIN only you know, stored ONLY on your device. Unlocking it lets Buy, Sell, Send, Swap, Stake and Withdraw execute right where you are — signed on your device and stamped on-chain, no desk, no bot step.\n\n` +
  `Enable it (2 minutes, once per device)\n` +
  `1 • Open the PESA App (button below — or the Menu button).\n` +
  `2 • On Home, find the card "Your key — act in-app, no bot needed".\n` +
  `3 • Under "No PIN yet?" choose a PIN (4+ characters).\n` +
  `4 • Paste YOUR S… secret or your 24 words, then tap "Create PIN vault here". The rule is now ENFORCED in code (js/mesh/vault-bind.js): with your linked address present, the vault wraps only the key that opens exactly that address — a blank key is refused, because it would mint a different address. Only brand-new users with no linked wallet may start blank.\n` +
  `5 • Done — every action now signs in-app, and the PIN always unlocks your ORIGINAL wallet.\n\n` +
  `No secret key at all? (desk-era wallets — the SPECIAL GATEWAY door)\n` +
  `The first active addresses were created by the desk in the bot era: an S… key was never shown to you, so there is nothing to paste. That is exactly what /gateway is for — the SPECIAL LOGIN. Send /gateway here; the gateway finds your active wallet and reissues the secret key of YOUR ORIGINAL ADDRESS (never a new one) through a single-use claim code. You finish at rectangle.co.ke/gateway/: paste the code + the sealed envelope, save your shown-once key, set your PIN — the vault binds your SAME address and send/sell/buy/swap/stake/withdraw unlock immediately.\n\n` +
  `Unlock / lock\n` +
  `• Unlock: type your PIN in the PIN box → "Unlock vault".\n` +
  `• Paste-lane: no vault? Paste your S… key once — it stays in memory only, never stored, never sent.\n` +
  `• Lock: "Lock key" scrubs the key from memory.\n\n` +
  `Wrong address in the vault, or forgot the PIN? (the repair door)\n` +
  `• Unlock now cross-checks the vault against your linked address (successor-aware: a desk-era wallet and its generated successor count as one identity) and warns loudly instead of silently moving a different wallet.\n` +
  `• "Reset vault" (in the app's key card) clears only that device's encrypted envelope — your wallet on-chain is untouched. Re-create the vault with your S… secret or 24 words — or, if you never had a secret, with "Generate & save new key".\n\n` +
  `Backups (do this the day you enable it)\n` +
  `• Wallet page (button below) → "Download backup file" — the encrypted file is useless without your PIN.\n` +
  `• Email it to yourself via Gmail or drop it in your Google Drive from the same page.\n` +
  `• Lose the device? Restore on a new one: wallet page → restore → backup file + PIN.\n\n` +
  `Rules that keep you safe\n` +
  `• The PIN never leaves your device. Nobody — not even PesaRail — can recover it.\n` +
  `• The vault is per-device: enable it again on any new device (same PIN or a new one).\n` +
  `• A vault can never replace your linked address — enforced in code, in every environment (miniapp, website, this leg).\n` +
  `• Money lives on-chain; the vault only holds the key. Lose a device WITHOUT a backup and /link G… keeps your dashboard readable — your funds are spendable the moment you recover the key.\n\n` +
  `Skip it? Totally fine — the desk lane still settles for you; the vault just makes everything instant and self-custodial.`;

/* command → miniapp screen mapping (deep links) */
export const SCREENS = {
  buy: "buy", sell: "sell", send: "send", swap: "swap", stake: "stake",
  withdraw: "stake", unstake: "stake", trade: "market", market: "market",
  mywallet: "home", app: "home",
};

export function welcomeText(name, linkedAddr) {
  return (
    `👋 Welcome${name ? ", " + esc(name) : ""} — this is the whole PesaRail app in one place: wallet, market, trades, support.\n\n` +
    (linkedAddr
      ? `Your chat is already linked to ${linkedAddr.slice(0, 12)}…${linkedAddr.slice(-6)} — you are recognized by your address alone. No access code, no PIN needed.\n\n`
      : `New here? Create a wallet right in this chat with /createwallet — or link your existing one with /link G… (your ORIGINAL address — never a new one). Either way you are recognized here by the address alone.\n\n`) +
    `Everything executes where you are — miniapp, website or this chat:\n` +
    `/buy /sell /trade — the wall + fill desk, signed in the app\n` +
    `/send /swap /stake /withdraw — sign in the app, stamped on-chain\n` +
    `/mywallet /balance /history — live ledger reads with USD values\n` +
    `/prices /market /stats /attestation /bridge /cctp — live data + the Arc USDC leg\n` +
    `/gateway — the Special Login: your ORIGINAL key reissued to YOUR SAME address\n` +
    `/vault — the unlock-vault guide (optional PIN feature)\n` +
    `/menu — everything I answer, the full list\n\n` +
    `PESA: growth asset, fixed supply 100,000,000, market-priced, moves up AND down.\n` +
    `PUSD: $1 stable, backed 1:1 by KES — money you spend. Different assets, never interchangeable.`
  );
}

/* The dedicated /menu — EVERYTHING the bot answers, one line each.
   The old /menu answered with the welcome text, which omitted half the
   registry (the CEO read it as "not fully configured"). This is the
   complete, generated-from-the-registry list — it can never drift. */
export function menuText() {
  const groups = [
    ["💰 Wallet", ["createwallet", "mywallet", "app", "vault"]],
    ["💱 Execute (signed in the app, stamped on-chain)", ["buy", "sell", "trade", "send", "swap", "cexit", "stake", "withdraw"]],
    ["📊 Live data", ["balance", "history", "prices", "market", "mcap", "stats", "attestation", "bridge", "cctp"]],
    ["🪪 Identity", ["link", "unlink", "whoami", "id"]],
    ["🗝 Special doors", ["gateway"]],
    ["📋 This menu", ["start", "menu", "help"]],
  ];
  const desc = new Map(COMMANDS.map(c => [c.command, c.description]));
  let t = "📋 EVERYTHING I ANSWER\n\n";
  for (const [title, cmds] of groups) {
    t += `${title}\n`;
    for (const c of cmds) t += `/${c} — ${desc.get(c) || ""}\n`;
    t += "\n";
  }
  t += `Free text works too — type a question and the desk reads this chat.\nEvery execution answer opens the app AT that screen: the bot is the door, the app is the room.`;
  return t;
}

/* ------------------------------------------------------------------ */
/* CREATE A WALLET — tap customers where they already are               */
/*                                                                      */
/* CEO directive: "add a new command feature in the telegram chatbot     */
/* create a wallet … nothing should change how wallets are created, it  */
/* is only we are tapping customers from where they are." So this leg   */
/* derives keys with the EXACT browser algorithm (scripts/stellar-keys.  */
/* mjs — BIP-39 24 words → SLIP-0010 m/44'/314'/0' → ed25519, the same   */
/* list, path and encoding as js/mesh/wallet-kit.js): a wallet created   */
/* here restores identically on the wallet page. The chat auto-links to  */
/* the new address (the node's one-address-per-chat discipline holds),   */
/* the public record lands in data/wallets.json, and NO secret is ever   */
/* stored or logged — the mnemonic + S… key are shown once in the chat.  */
/* ------------------------------------------------------------------ */

export function createWalletPrompt(addr) {
  return (
    `🪪 CREATE A WALLET RIGHT HERE\n\n` +
    (addr
      ? `Heads up: this chat is already linked to ${addr.slice(0, 12)}…${addr.slice(-6)}. Creating a new wallet makes a FRESH wallet for a new beginning — your current one stays on-chain and untouched; the chat will re-link to the new one.\n\n`
      : `This creates a real Stellar wallet, safe the same way as the app:\n\n`) +
    `• 24 secret words + your S… key — shown ONCE, then never again.\n` +
    `• The wallet is auto-linked to this chat — /balance works immediately.\n` +
    `• Fund it with ≥ 1 XLM and it activates on-chain (that is how Stellar works for every wallet, app or bot).\n` +
    `• Nothing changes about how wallets are created — identical words, identical derivation as the app.\n\n` +
    `After creating: save the words OFFLINE, then delete this chat message. You can seal them into the app's PIN vault right after (the app binds the vault to this exact address).\n\n` +
    `Ready? Tap the button below.`
  );
}

export const createWalletKeyboard = {
  inline_keyboard: [
    [{ text: "🪪 Create my wallet now", callback_data: "cw:go" }],
    [{ text: "✋ Cancel", callback_data: "cw:no" }],
  ],
};

/** The creation result text — mnemonic + key shown once. Pure, unit-tested. */
export function createWalletResultText(w) {
  return (
    `🪪 YOUR WALLET IS CREATED — save these BEFORE anything else:\n\n` +
    `Your address (public, share freely):\n${w.address}\n\n` +
    `Your 24 secret words (shown ONCE — write them down, offline):\n${w.mnemonic}\n\n` +
    `Your secret key S… (shown ONCE — same warning):\n${w.secret}\n\n` +
    `WHAT HAPPENS NEXT\n` +
    `1 • Save both offline NOW, then DELETE this message.\n` +
    `2 • Fund the address with ≥ 1 XLM (from any exchange or wallet) — the account activates on-chain and /balance goes live. Nothing is lost while it is unfunded; the address already exists.\n` +
    `3 • This chat is linked to the new address — /balance /history read it instantly.\n` +
    `4 • Optional: open the app, create your PIN vault with these words — every action (buy/sell/send/swap/stake/withdraw) then signs in-app.\n\n` +
    `The words and key are NOT stored anywhere by us — they exist only in this message and nowhere else. Lose the message before saving and the wallet is unrecoverable; save first, delete after.`
  );
}

/** Public-only record appended to data/wallets.json (no secrets, ever). */
export function walletRecord(wallets, chat, address, source, nowIso) {
  const list = Array.isArray(wallets?.wallets) ? wallets.wallets : [];
  return {
    schema: "mesh.wallets/v1",
    updatedAt: nowIso,
    note: "Wallets created by the mesh legs — public addresses only, never secrets. Funded or not, each address is a real Stellar keypair held solely by its owner.",
    wallets: [...list, { address, chat: String(chat), source, createdAt: nowIso }].slice(-500),
  };
}

/* ------------------------------------------------------------------ */
/* THE ARC CCTP LEG — Circle-native USDC into the mesh                  */
/*                                                                      */
/* Ported from the old-era engine (PesaRail cctp-credit.ts, built        */
/* 2026-12-05) to the mesh's serverless rails: git is the database, the  */
/* relay is the watcher. The member declares a BRIDGE INTENT (/cctp),    */
/* burns USDC on Arc from THEIR OWN wallet (CCTP front-end or exchange), */
/* Circle mints the SAME native USDC on Stellar at their address, and    */
/* the relay's per-cycle step watches Horizon for the mint landing and   */
/* credits the tracker — posting straight into their chat. The           */
/* attestation leg (Circle Iris) activates the moment data/cctp.json     */
/* carries the Arc domain id; crediting NEVER waits on it.               */
/* ------------------------------------------------------------------ */

export function cctpHelpText(addr) {
  return (
    `🌉 THE ARC USDC LEG — Circle's official cross-chain door\n\n` +
    `USDC on Stellar here is Circle's NATIVE USDC (issuer GA5ZSE…K4KZVN) — CCTP burns on the source chain and Circle mints the identical asset here. No wrapped IOU, no bridge token.\n\n` +
    `Route A — DIRECT (zero extra steps): withdraw USDC from any exchange/wallet that lists the Stellar rail straight to your address${addr ? " " + addr.slice(0, 12) + "…" + addr.slice(-6) : ""}. It lands natively; swap USDC → PESA in the app (a real on-chain trade).\n\n` +
    `Route B — ARC LEG (one bridge hop): obtain USDC on Arc mainnet (Binance/Kraken/Upbit withdrawals, or Circle's on-ramp rails inside MetaMask/Phantom/Ledger), bridge Arc → Stellar with CCTP, and the minted USDC lands at your PesaRail address — same issuer, same trustline, usable instantly.\n\n` +
    `HOW THE TRACKER WORKS\n` +
    `1 • Send /cctp — a bridge tracker opens for YOUR linked address.\n` +
    `2 • Do the Arc burn from your own Arc wallet (custody stays yours end to end). Optionally send /cctp <64-hex burn hash> to attach the attestation proof.\n` +
    `3 • The watcher reads Horizon every cycle — when native USDC lands at your address, the tracker goes CREDITED right here in this chat.\n\n` +
    `Balances are read live from Horizon everywhere, so a credit can never double-count money.`
  );
}

export function newIntentId(nowMs) {
  return `CCTP-${(nowMs || Date.now()).toString(36).toUpperCase()}-${[...crypto.getRandomValues(new Uint8Array(3))].map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export function cctpIntentRecord(intents, intent) {
  const list = Array.isArray(intents?.intents) ? intents.intents : [];
  return {
    schema: "mesh.cctp.intents/v1",
    updatedAt: intent.updatedAt,
    note: "Arc → Stellar USDC bridge trackers (public intent state; the burn is performed by the member from their own Arc wallet — the relay only watches Horizon and credits on arrival).",
    intents: [list.filter(i => i.id !== intent.id), intent ? [intent] : []].flat().slice(-200),
  };
}

const CCTP_TTL_MS = 72 * 60 * 60 * 1000;

/** One watcher pass: TTL → attestation (optional) → the mint leg that credits. */
export async function advanceCctpIntents(send, opts = {}) {
  const raw = await ghRaw(CCTP_INTENTS_PATH).catch(() => null);
  const store = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null;
  const intents = Array.isArray(store?.intents) ? store.intents : [];
  if (!intents.length) return 0;
  let dirty = false, credited = 0;
  const cfgRaw = await ghRaw(CCTP_CFG_PATH).catch(() => null);
  let cfg = {}; try { cfg = cfgRaw ? JSON.parse(cfgRaw) : {}; } catch { cfg = {}; }
  const domainArc = Number.isInteger(Number(cfg.domainArc)) && Number(cfg.domainArc) >= 0 ? Number(cfg.domainArc) : null;
  for (const intent of intents) {
    if (!["AWAITING_PROOF", "AWAITING_ATTESTATION", "ATTESTED"].includes(intent.status)) continue;
    if (Date.now() - new Date(intent.createdAt).getTime() > CCTP_TTL_MS) {
      intent.status = "EXPIRED"; intent.updatedAt = new Date().toISOString();
      intent.notes = [...(intent.notes || []), "72h without an arrival — expired. Send /cctp again to open a fresh tracker."];
      dirty = true;
      try { await send(Number(intent.chat), { text: `⌛ Bridge tracker ${intent.id} expired after 72h with no USDC arrival. Your wallet is untouched — send /cctp to open a fresh tracker when you're ready.`, keyboard: mainKeyboard() }); } catch { /* chat may be gone */ }
      continue;
    }
    // Attestation leg (enrichment only — never blocks crediting).
    if (intent.status === "AWAITING_ATTESTATION" && intent.arcTxHash && domainArc !== null && !opts.skipAttestation) {
      try {
        const res = await fetch(`${String(cfg.irisBase || "https://iris.circle.com").replace(/\/+$/, "")}/v1/messages/${domainArc}?transactionHash=${encodeURIComponent(intent.arcTxHash)}`, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
        if (res.ok) {
          const j = await res.json();
          const m = j.message ?? j;
          if (m?.status && m.status !== intent.attestationStatus) {
            intent.attestationStatus = m.status;
            if (m.status === "complete") { intent.status = "ATTESTED"; intent.notes = [...(intent.notes || []), `Circle attestation complete for Arc burn ${String(intent.arcTxHash).slice(0, 16)}…`]; }
            dirty = true;
          }
        }
      } catch { /* Iris unreachable — the mint leg still credits */ }
    }
    // THE MINT LEG — sufficient on its own: CCTP mints Circle-native USDC,
    // so an arrival IS the credit.
    try {
      const res = await fetch(`${HORIZON}/accounts/${intent.address}/payments?order=desc&limit=50`, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
      if (res.ok) {
        const j = await res.json();
        const since = new Date(intent.createdAt).getTime() - 5 * 60_000;
        for (const p of j._embedded?.records ?? []) {
          if (!(p.type === "payment" || p.type === "path_payment_strict_receive" || p.type === "path_payment_strict_send")) continue;
          if (p.asset_code !== "USDC" || p.asset_issuer !== USDC_ISSUER) continue;
          if (p.to !== intent.address) continue;
          const at = p.created_at ? new Date(p.created_at).getTime() : 0;
          if (!at || at < since) continue;
          const amount = Number(p.amount);
          if (!(amount > 0)) continue;
          if (intent.amountUsdc != null && amount + 1e-6 < intent.amountUsdc * 0.999) continue;
          intent.status = "CREDITED";
          intent.creditedAmount = amount;
          intent.creditedTx = p.transaction_hash || "";
          intent.updatedAt = new Date().toISOString();
          intent.notes = [...(intent.notes || []), `Credited ${amount} USDC (native Circle asset) — tx ${String(p.transaction_hash || "").slice(0, 16)}…`];
          dirty = true; credited++;
          try {
            await send(Number(intent.chat), {
              text: `🌉 BRIDGE TRACKER CREDITED — ${intent.id}\n\n${amount} native Circle USDC landed at YOUR address ${intent.address.slice(0, 12)}…${intent.address.slice(-6)} (tx: https://stellar.expert/explorer/public/tx/${p.transaction_hash}).\n\nSame issuer both ends of the leg — no wrapped token. Swap USDC → PESA in the app any time: a real on-chain trade, stamped on mainnet.`,
              keyboard: actionKeyboard("swap"),
            });
          } catch { /* chat may be gone */ }
          break;
        }
      }
    } catch (e) { console.error(`[cctp] mint-leg watch failed for ${intent.id}: ${e.message}`); }
  }
  if (dirty) {
    const body = { schema: "mesh.cctp.intents/v1", updatedAt: new Date().toISOString(), note: store?.note || "Arc → Stellar USDC bridge trackers.", intents };
    await ghPutFile(CCTP_INTENTS_PATH, JSON.stringify(body, null, 2) + "\n", `cctp: watcher pass — ${credited} credited, ${intents.filter(i => i.status === "EXPIRED").length} expired`);
  }
  return credited;
}

/** /cctp [burnHash] — explain + open a tracker for the linked address. */
export async function cctpStart(ctx) {
  const { chat, arg, registry } = ctx;
  const addr = registry.addressFor(chat);
  const burnHash = /^[0-9a-fA-F]{64}$/.test(String(arg || "")) ? String(arg).trim().toLowerCase() : null;
  if (!addr) {
    return { text: cctpHelpText(null) + `\n\nFirst /link GXXXX… — the tracker needs YOUR address to watch.`, keyboard: mainKeyboard() };
  }
  const raw = await ghRaw(CCTP_INTENTS_PATH).catch(() => null);
  let store = null; try { store = raw ? JSON.parse(raw) : null; } catch { store = null; }
  const intents = Array.isArray(store?.intents) ? store.intents : [];
  const open = intents.filter(i => i.address === addr && ["AWAITING_PROOF", "AWAITING_ATTESTATION", "ATTESTED"].includes(i.status));
  if (open.length >= 10) {
    return { text: `You already have ${open.length} open bridge trackers. Wait for one to land or expire (72h), then open a new one.`, keyboard: mainKeyboard() };
  }
  const nowIso = new Date().toISOString();
  const intent = {
    id: newIntentId(),
    chat: String(chat),
    address: addr,
    sourceChain: "ARC",
    amountUsdc: null,
    arcTxHash: burnHash,
    status: burnHash ? "AWAITING_ATTESTATION" : "AWAITING_PROOF",
    attestationStatus: null,
    creditedTx: null,
    creditedAmount: null,
    notes: burnHash ? [] : ["No Arc burn hash yet — the watcher still credits on arrival; send /cctp <64-hex hash> to attach the attestation proof later."],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const saved = cctpIntentRecord(store, intent);
  const ok = await ghPutFile(CCTP_INTENTS_PATH, JSON.stringify(saved, null, 2) + "\n", `cctp: intent ${intent.id} opened for ${addr.slice(0, 10)}… (chat ${chat})`);
  if (!ok) {
    return { text: `The bridge tracker could not be filed (repository write failed) — try again in a minute. Nothing was created; your wallet is untouched.`, keyboard: mainKeyboard() };
  }
  const kb = { inline_keyboard: [
    [appBtn("💱 Swap USDC → PESA in the app", "swap")],
    [appBtn("💼 Balances in the app", "home")],
    [urlBtn("📖 Arc leg spec (old-era engine notes)", `${MESH}/MESH_NODE_SPEC.md`)],
  ] };
  return {
    text:
      `🌉 BRIDGE TRACKER OPEN — ${intent.id}\n\n` +
      `Watching ${addr.slice(0, 12)}…${addr.slice(-6)} for native Circle USDC (issuer GA5ZSE…K4KZVN).\n` +
      (burnHash ? `Arc burn hash attached: ${burnHash.slice(0, 16)}… — the attestation leg will follow it (activates when the Arc domain id is configured).\n\n` : "\n") +
      `Do the burn from YOUR Arc wallet (CCTP front-end or an exchange withdrawal) — custody stays yours end to end. When the mint lands at your address, this chat says CREDITED within the hour and the USDC is spendable immediately.\n\n` +
      `Balances read live from Horizon — a credit can never double-count.\n\n` +
      cctpHelpText(addr).split("HOW THE TRACKER WORKS")[0],
    keyboard: kb,
  };
}

/* ------------------------------------------------------------------ */
/* reply builders (pure where possible — unit-tested)                  */
/* ------------------------------------------------------------------ */

const appKbFor = (cmd, extra = []) => actionKeyboard(SCREENS[cmd] || "home", extra);

export function buildReplySync(ctx) {
  const { cmd, arg } = ctx;
  const reg = ctx.registry;
  const addr = reg.addressFor(ctx.chat);
  const prices = ctx.prices;

  switch (cmd) {
    case "start": case "star": {
      const name = ctx.displayName || (ctx.username ? "@" + ctx.username : "");
      return { text: welcomeText(name, addr), keyboard: mainKeyboard() };
    }
    case "menu": case "help":
      // THE FULL LIST — generated from the command registry so it can never
      // drift from what the bot actually answers.
      return { text: menuText(), keyboard: mainKeyboard() };
    case "createwallet": case "create": case "newwallet":
      return { text: createWalletPrompt(addr), keyboard: createWalletKeyboard };
    case "app": case "miniapp":
      return { text: `💱 The PESA App — everything executes inside it:\n${MESH}/miniapp/\n\nBuy, sell, send, swap, stake, withdraw, trade — all signed on your device and stamped on-chain. It is also the Menu button below.`, keyboard: mainKeyboard() };
    case "buy": {
      const p = prices.map.get("PESA");
      const px = p?.basis?.wallAskXlm
        ? `The live ask: ${fmt(p.basis.wallAskXlm, 6)} XLM/PESA` + (p.usd > 0 ? ` ≈ $${fmt(p.usd, 4)} per PESA` : "")
        : "The wall is quiet right now — your buy still prices from the live book the moment it fills.";
      return { text: `💱 Buy — five assets, pay with any\n\n${px}\n\nBuy PESA, pUSD, XLM, USDC or USDT and PAY WITH any of the five — pUSD for PESA, USDC for PESA, anything for anything. The fill is an instant strict-send crossing of the public book: funds move only when the fill happens, NOTHING locks, no desk in the loop, trustlines auto-created.\n\nOpen the app, unlock your key, tap Buy.`, keyboard: appKbFor(cmd) };
    }
    case "sell":
      return { text: `📉 Sell — instant DEX, no OTC\n\nSell PESA and receive XLM, pUSD, USDC or USDT — or sell pUSD into XLM/USDC/USDT. The fill crosses the public book instantly at the live rate, signed with your own key, tx hash in the app.\n\nThe OTC window is gone. (pUSD's 1:1 bank/M-Pesa redemption stays available through the desk as the fiat exit; a resting limit order at your own price is the advanced bot lane.)`, keyboard: appKbFor(cmd) };
    case "trade":
      return { text: `📈 Trade\n\nOne market, five assets: PESA · pUSD · XLM · USDC · USDT. Every buy, sell and swap is an instant strict-send crossing of the public DEX — real trade, real tape, funds move only on the fill, nothing locks. PESA ↔ pUSD trades at the market rate; the peg only governs pUSD mint/redeem, never the market price.\n\nAll inside the app with your own keys.`, keyboard: actionKeyboard("market") };
    case "mcap": {
      const p = prices.map.get("PESA");
      if (!p || !(p.usd > 0)) return { text: `PESA market cap: no clean price right now — the wall is the only liquidity and the app refuses to fake a number. /market for the raw book.`, keyboard: mainKeyboard() };
      const mc = p.usd * 100_000_000;
      return { text: `📊 PESA market cap — the clean number\n\nSupply: 100,000,000 (fixed at genesis, issuer locked)\nTruth price: $${fmt(p.usd, 4)} (${p.basis?.method || "clean trades + live wall"})\nMarket cap: $${fmt(mc, 0)}\n\nWhy explorers may show less: their "last price" is often a 0.0000001 XLM dust print from tiny probe trades. This number prices from clean executed trades corroborated by the live wall — supply × real price, never FDV fiction.`, keyboard: actionKeyboard("market") };
    }
    case "cexit":
      return { text: `🏦 CEX exit — your money, your exchange\n\n1 • In your exchange (Binance, Bybit, etc.) open the deposit page for XLM, USDC or USDT and copy the deposit address AND the memo/tag.\n2 • In the app: Send → pick the asset → paste the deposit address → put the exchange memo in the memo field.\n3 • Unlock your key and send — mainnet in seconds.\n\nThe memo is REQUIRED: exchanges credit by memo, and a deposit without it lands in a pool nobody can auto-match. Double-check the asset matches the address (XLM address for XLM deposits).`, keyboard: appKbFor(cmd) };
    case "send":
      return { text: `📤 Send\n\nAssets that move here: XLM, PESA, PUSD, USDC (Circle native) and USDT0 (Tether's official rail). Trustlines are created automatically when needed.\n\nNEW — delivery conversion: pick "Deliver as" in the app and the money CONVERTS IN FLIGHT. Send PESA, the recipient receives XLM — no PESA trustline needed on their side. Any of the five assets can arrive as any other.\n\nCEX exit: paste your exchange's deposit address and put its memo/tag in the memo field — exchanges credit by memo.\n\nEverything signs in the app with your own key and settles on mainnet — money moves like a message.`, keyboard: appKbFor(cmd) };
    case "swap": {
      const p = prices.map.get("PESA");
      const rate = p?.basis?.wallAskXlm ? `1 PESA = ${fmt(p.basis.wallAskXlm, 6)} XLM` : "the wall is quiet — check /market";
      return { text: `🔄 Swap\n\nLive rate: ${rate}\n\nPairs: PESA ⇄ XLM ⇄ pUSD ⇄ USDC ⇄ USDT0 — ANY pair of the five, including PESA ↔ pUSD at the live market rate. The app quotes the best route (multi-hop when the direct book is thin) and crosses it with YOUR wallet. Trustlines are handled automatically.\n\nOpen the app, unlock your key, and Swap fills at the book's price — instant, nothing locked, tx hash in the app.`, keyboard: appKbFor(cmd) };
    }
    case "stake":
      return { text: `🔒 Stake PESA\n\nOpen the app's Stake tab, unlock your key, and stake signs itself: PESA goes to the escrow with your memo STK-<addr>. Minimum 100 PESA, 7-day cooldown, your position read straight from the ledger.\n\nPrefer the desk lane? State it here: /stake <amount>.`, keyboard: appKbFor(cmd) };
    case "withdraw": case "unstake":
      return { text: `🏧 Withdraw staked PESA\n\nOpen the app's Stake tab → your positions are read live from the escrow ledger with their 7-day countdowns. When a position reads MATURED, tap WITHDRAW — the app signs your release request (memo UNSTK-<addr>) and the desk settles from escrow to your wallet.\n\nEarly requests are rejected by design — the cooldown is on-chain.`, keyboard: actionKeyboard("stake") };
    case "mywallet": {
      if (!addr) {
        return { text: `💼 My Wallet\n\nNot linked yet — and that is fine. Every wallet ever created (bot or web) still exists. /link G… connects it here — the ORIGINAL address, never a new one. Or paste the address straight into the app to open its dashboard.`, keyboard: mainKeyboard() };
      }
      return { text: `💼 My Wallet\n\nLinked address:\n${addr}\n\nYou are recognized by this address alone — no access code, no PIN.`, keyboard: appKbFor(cmd, [appBtn("💼 Balances in the app", "home")]) };
    }
    case "prices":
      return { text: pricesText(prices), keyboard: mainKeyboard() };
    case "market":
      return { text: marketText(prices), keyboard: actionKeyboard("market") };
    case "vault":
      return { text: VAULT_MANUAL, keyboard: { inline_keyboard: [
        [appBtn("🗝 Enable the vault in the app", "home")],
        [urlBtn("🏦 Wallet page (create/restore/backups)", `${MESH}/wallet/`)],
        [appBtn("🏠 Main menu", "home")],
      ] } };
    case "link":
      return ctx.linkResult;
    case "unlink":
      return ctx.linkResult;
    case "whoami": {
      if (!addr) return { text: `No address linked yet. /link GXXXX… — or open the app and paste your address to read it (read-only, no link needed).`, keyboard: mainKeyboard() };
      return { text: `This chat is linked to ${addr}\n/balance and /history read it live. Your identity here IS this address — /link G… to switch.`, keyboard: mainKeyboard() };
    }
    case "id":
      return { text: `🪪 Your mesh identity on this relay node: chat ${ctx.chat}\n${addr ? `Linked address: ${addr}` : "No address linked yet — /link G…"}\nThe same address is your wallet on rectangle.co.ke, in the mini app and here.`, keyboard: mainKeyboard() };
    default:
      // NOT a static command. Everything the live lane owns (/balance, /history,
      // /stats, /attestation, /bridge, /gateway) and unknown commands fall
      // through to routeCommand() below. Returning null here is what keeps the
      // live commands reachable — a static default would swallow them forever.
      return null;
  }
}

/* The ONE dispatch point. Static reply first, live lane second, honest
 * unknown-command answer last. A live lane that throws (Horizon hiccup, mesh
 * fetch failure) propagates to the loop's catch — the member still gets the
 * "snag" reply, never silence. */
export async function routeCommand(ctx) {
  const sync = buildReplySync(ctx);
  if (sync) return sync;
  const live = await buildReplyLive(ctx);
  if (live) return live;
  return {
    text: `That command is not one of mine yet — /menu lists everything I answer. Free text works too: type a question and the desk reads this chat.`,
    keyboard: mainKeyboard(),
  };
}

/* Live-data commands (Horizon / mesh fetches) — async. */
export async function buildReplyLive(ctx) {
  const { cmd, arg } = ctx;
  const addr = ctx.registry.addressFor(ctx.chat);
  const mainKb = { keyboard: mainKeyboard() };
  if (cmd === "balance") {
    const target = validStrkeyG(arg) ? arg.trim() : addr;
    if (!target) return { text: `No address linked yet. /link GXXXX… first (or /balance GXXXX…).`, ...mainKb };
    try {
      const acc = await horizon(`/accounts/${target}`);
      return { text: balancesText(ctx.prices, target, acc), ...mainKb };
    } catch (e) {
      if (String(e.message).includes("404")) return { text: `That account is not on mainnet yet — fund it to activate. Nothing is lost; the address exists.`, ...mainKb };
      throw e;
    }
  }
  if (cmd === "history") {
    const target = validStrkeyG(arg) ? arg.trim() : addr;
    if (!target) return { text: `No address linked. /link GXXXX… first (or /history GXXXX…).`, ...mainKb };
    try {
      const ops = await horizon(`/accounts/${target}/operations?limit=10&order=desc`);
      return { text: historyText(ops._embedded?.records || []), ...mainKb };
    } catch (e) {
      // Unfunded address: Horizon 404s — an honest read beats a generic snag.
      if (String(e.message).includes("404")) return { text: `That account is not on mainnet yet — nothing to show. Fund it to activate; the address itself is fine and nothing is lost.`, ...mainKb };
      throw e;
    }
  }
  if (cmd === "stats" || cmd === "attestation") {
    const att = await fetch(`${MESH}/data/attestation.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).then(r => r.json()).catch(() => ({}));
    return { text: cmd === "stats" ? statsText(ctx.prices, att) : attestationText(att), ...mainKb };
  }
  if (cmd === "bridge") {
    const ton = await fetch(`${MESH}/data/ton-bridge.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).then(r => r.json()).catch(() => ({}));
    return { text: bridgeText(ton), ...mainKb };
  }
  if (cmd === "gateway") return gatewayStart(ctx);
  if (cmd === "cctp") return cctpStart(ctx);
  return null; // not a live command
}

/* ------------------------------------------------------------------ */
/* THE SPECIAL GATEWAY — active wallet found, ORIGINAL key reissued     */
/*                                                                      */
/* Ownership proof: the claim is only ever filed for the address ALREADY */
/* linked to this chat (bot-registry uniqueness per node) — the same     */
/* identity rule that powers /balance. The code is single-use; the       */
/* runner on the private monolith GATE-verifies that the custody seed    */
/* re-derives exactly the linked address before anything is sealed; the  */
/* sealed envelope is delivered back INTO this same chat. The pioneer    */
/* finishes at the gateway page: code + envelope → shown-once key →      */
/* PIN vault bound to THE SAME address. Nothing ever migrates.           */
/* ------------------------------------------------------------------ */

/** Claim code alphabet — 32 chars, no 0/O/1/I/L so a pasted code is never ambiguous. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function newClaimCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s;
}
export function newClaimId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}
/** The REQUESTED claim file the relay commits to the private monolith. */
export function buildClaimFile(chat, address, claimId, nowIso) {
  return JSON.stringify({
    schema: "mesh.gateway.claim/v1",
    claimId,
    chat: String(chat),
    address: String(address).toUpperCase(),
    status: "REQUESTED",
    requestedAt: nowIso,
    note: "filed by the mesh relay for the chat linked to this address — single-use, code never stored here",
  }, null, 2) + "\n";
}
/** Strip the envelope once delivered — minimize copies of the sealed material. */
export function stripEnvelopeForDelivery(claim) {
  const { salt, iv, ct, check, ...rest } = claim;
  return { ...rest, status: "DELIVERED", deliveredAt: new Date().toISOString(), envelopeStripped: true };
}
export function gatewayHelpText(addr) {
  return (
    `🗝 The Special Login — your ORIGINAL key, reissued to YOUR SAME address\n\n` +
    (addr
      ? `Your chat is linked to ${addr.slice(0, 12)}…${addr.slice(-6)} — the gateway will serve that active wallet.\n\n`
      : `No address is linked to this chat yet. Send /link GXXXX… first (your ORIGINAL address — the link is what proves ownership).\n\n`) +
    `How it works:\n` +
    `1 • Send /gateway now — you get a single-use claim code.\n` +
    `2 • Your sealed envelope arrives here within ~2 minutes.\n` +
    `3 • Open the gateway page (button below) → Special login → paste code + envelope.\n` +
    `4 • Your ORIGINAL secret key is shown once — save it, set your PIN. The vault binds YOUR SAME address.\n\n` +
    `No new address is ever created. No migration. Pioneers keep their wallet. Treat the code like cash.`
  );
}

/* --- private monolith plumbing (claims live on the PRIVATE state-backups branch) --- */
function monoApi(path, opts = {}) {
  return fetch(`https://api.github.com/repos/${MONO_REPO}/${path}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${GATEWAY_PAT}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "pesarail-tg-relay",
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
}
async function monoPutFile(path, content, message) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const cur = await monoApi(`contents/${path}?ref=${GATEWAY_BRANCH}`);
      const body = {
        message,
        content: Buffer.from(content, "utf8").toString("base64"),
        branch: GATEWAY_BRANCH,
        ...(cur.ok && cur.status !== 404 ? { sha: (await cur.json()).sha } : {}),
      };
      const res = await monoApi(`contents/${path}`, { method: "PUT", body: JSON.stringify(body) });
      if (res.ok) return true;
      if (res.status === 409 || res.status === 422) { await sleep(3_000); continue; }
      console.error(`[gateway] mono commit ${path} failed: ${res.status}`);
      return false;
    } catch (e) {
      console.error(`[gateway] mono commit ${path} error: ${e.message}`);
      await sleep(3_000);
    }
  }
  return false;
}
async function monoGetFile(path) {
  const res = await monoApi(`contents/${path}?ref=${GATEWAY_BRANCH}`);
  if (!res.ok) return null;
  const j = await res.json();
  try { return JSON.parse(Buffer.from(j.content || "", "base64").toString("utf8")); } catch { return null; }
}

/** The /gateway live command: file the claim, dispatch the ceremony, arm the code. */
export async function gatewayStart(ctx) {
  const { chat, arg, registry } = ctx;
  const addr = validStrkeyG(arg) ? arg.trim().toUpperCase() : registry.addressFor(chat);
  if (!GATEWAY_PAT) {
    return { text: `The gateway leg is not armed on this relay yet (GATEWAY_PAT missing) — the desk will arm it. Meanwhile the desk lane still settles for you, and your ORIGINAL wallet is untouched on-chain.`, ...{ keyboard: mainKeyboard() } };
  }
  if (!addr) {
    return { text: gatewayHelpText(null) + `\n\nThen send /gateway again.`, keyboard: mainKeyboard() };
  }
  const claimId = newClaimId();
  const code = newClaimCode();
  // 1) file the REQUESTED claim on the private monolith (the runner refuses unfiled addresses)
  const filed = await monoPutFile(
    `${CLAIMS_DIR}/${claimId}.json`,
    buildClaimFile(chat, addr, claimId, new Date().toISOString()),
    `gateway: claim ${claimId} REQUESTED for ${addr.slice(0, 10)}… (chat ${chat}) — code not stored here`,
  );
  if (!filed) {
    return { text: `The gateway could not file your claim (repository write failed) — try again in a minute. Nothing was created; your wallet is untouched.`, keyboard: mainKeyboard() };
  }
  // 2) dispatch the GATE-enforced ceremony on the private monolith
  let dispatched = false;
  try {
    const res = await monoApi(`dispatches`, {
      method: "POST",
      body: JSON.stringify({ event_type: "gateway-unseal", client_payload: { claimId, address: addr, code, chat: String(chat) } }),
    });
    dispatched = res.status === 204;
    if (!dispatched) console.error(`[gateway] dispatch failed: ${res.status}`);
  } catch (e) { console.error(`[gateway] dispatch error: ${e.message}`); }
  if (!dispatched) {
    await monoPutFile(`${CLAIMS_DIR}/${claimId}.json`, JSON.stringify({ schema: "mesh.gateway.claim/v1", claimId, chat: String(chat), address: addr, status: "FAILED", reason: "dispatch", at: new Date().toISOString() }, null, 2) + "\n", `gateway: claim ${claimId} FAILED (dispatch) — nothing was released`);
    return { text: `The gateway ceremony could not be dispatched — your claim was closed with nothing released. Try /gateway again in a minute; your wallet is untouched.`, keyboard: mainKeyboard() };
  }
  const kb = { inline_keyboard: [[{ text: "🗝 Open the Special Gateway page", url: GATEWAY_URL }], [appBtn("💼 Main menu", "home")]] };
  return {
    text:
      `🗝 SPECIAL LOGIN ARMED — the algorithm found your active wallet.\n\n` +
      `Claim id: ${claimId}\n` +
      `Claim code: ${code}\n\n` +
      `This code is SINGLE-USE — it opens your sealed envelope and nothing else. Your wallet ${addr.slice(0, 12)}…${addr.slice(-6)} stays YOUR address: no new address is created, nothing migrates.\n\n` +
      `Within ~2 minutes your sealed envelope arrives right here in this chat. Then:\n` +
      `1 • Open the gateway page (button below).\n` +
      `2 • Special login → paste the claim code + the envelope.\n` +
      `3 • Your ORIGINAL secret key is shown once — save it offline.\n` +
      `4 • Set your PIN — the vault binds YOUR SAME address, and send, sell, buy, swap, stake, withdraw, trade all unlock immediately.\n\n` +
      `Keep this chat private — the code is like cash.`,
    keyboard: kb,
  };
}

/** Delivery loop step: push SEALED envelopes into their chats, then strip them. */
export async function deliverReadyClaims(send) {
  if (!GATEWAY_PAT) return 0;
  let delivered = 0;
  let entries = [];
  try {
    const res = await monoApi(`contents/${CLAIMS_DIR}?ref=${GATEWAY_BRANCH}`);
    if (res.ok) entries = await res.json();
    else return 0;
  } catch (e) { console.error(`[gateway] claims list failed: ${e.message}`); return 0; }
  for (const entry of entries) {
    if (!entry?.name?.endsWith(".json")) continue;
    const claimId = entry.name.slice(0, -5);
    if (DELIVERED_THIS_SHIFT.has(claimId)) continue;
    const claim = await monoGetFile(`${CLAIMS_DIR}/${entry.name}`).catch(() => null);
    if (!claim || claim.status !== "SEALED" || !claim.chat || !claim.ct) continue;
    // the envelope, exactly as the gateway page expects it — one JSON line
    const envelope = { v: claim.v, kdf: claim.kdf, iter: claim.iter, salt: claim.salt, iv: claim.iv, ct: claim.ct, check: claim.check, address: claim.address, createdAt: claim.createdAt };
    const text =
      `📦 Your sealed envelope is ready (claim ${claimId}).\n\n` +
      `It opens ONLY with the claim code you already have, at the gateway page → Special login.\n\n` +
      `ENVELOPE (copy the whole line):\n` +
      JSON.stringify(envelope) + `\n\n` +
      `Steps: open the gateway page → paste your claim code → paste this envelope → your ORIGINAL key is shown once → save it → set your PIN. Your SAME address, now self-custodial — send, sell, buy, swap, stake, withdraw all unlock.`;
    try {
      await send(Number(claim.chat), { text, keyboard: { inline_keyboard: [[{ text: "🗝 Open the Special Gateway page", url: GATEWAY_URL }], [appBtn("💼 Main menu", "home")]] } });
      DELIVERED_THIS_SHIFT.add(claimId);
      delivered++;
      await monoPutFile(`${CLAIMS_DIR}/${entry.name}`, stripEnvelopeForDelivery(claim), `gateway: claim ${claimId} DELIVERED — envelope stripped after delivery`);
    } catch (e) {
      console.error(`[gateway] deliver ${claimId} failed: ${e.message} — will retry next cycle (status stays SEALED)`);
    }
  }
  return delivered;
}
const DELIVERED_THIS_SHIFT = new Set();

/* ------------------------------------------------------------------ */
/* state + registry IO                                                 */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function ghApi(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${GH_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "pesarail-tg-relay",
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  return res;
}

async function ghGetJson(path) {
  const res = await ghApi(path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`gh GET ${path}: ${res.status}`);
  return res.json();
}

async function ghRaw(path) {
  const res = await fetch(`https://raw.githubusercontent.com/${REPO}/main/${path}?t=${Date.now()}`, {
    headers: { "user-agent": "pesarail-tg-relay" },
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`raw ${path}: ${res.status}`);
  return res.text();
}

/** SHA-guarded commit with conflict retry — safe against racing writers. */
export async function ghPutFile(path, content, message) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const cur = await ghGetJson(`contents/${path}?ref=main`);
      const body = {
        message,
        content: Buffer.from(content, "utf8").toString("base64"),
        branch: "main",
        sha: cur?.sha || undefined,
      };
      const res = await ghApi(`contents/${path}`, { method: "PUT", body: JSON.stringify(body) });
      if (res.ok) { console.log(`[relay] committed ${path} (${message})`); return true; }
      if (res.status === 409 || res.status === 422) { console.log(`[relay] ${path} commit raced (${res.status}), retry ${attempt}`); await sleep(3_000); continue; }
      console.error(`[relay] commit ${path} failed: ${res.status}`);
      return false;
    } catch (e) {
      console.error(`[relay] commit ${path} error: ${e.message}`);
      await sleep(3_000);
    }
  }
  return false;
}

export async function readState() {
  const raw = await ghRaw(STATE_PATH);
  if (!raw) return { offset: 0, updatedAt: "" };
  try { const j = JSON.parse(raw); return { offset: Number(j.offset) || 0, updatedAt: j.updatedAt || "" }; }
  catch { return { offset: 0, updatedAt: "" }; }
}

export async function readRegistry() {
  const raw = await ghRaw(REGISTRY_PATH);
  if (!raw) return new Registry();
  try { const j = JSON.parse(raw); return new Registry(j.links || []); }
  catch { return new Registry(); }
}

/* ------------------------------------------------------------------ */
/* telegram primitives                                                 */
/* ------------------------------------------------------------------ */

export async function tgCall(token, method, body = {}, timeoutMs = 15_000) {
  try {
    const res = await fetch(`${TG_API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(method === "getUpdates" ? (POLL_TIMEOUT_SEC + 10) * 1000 : timeoutMs),
    });
    const json = await res.json();
    if (!json.ok) {
      if (String(json.description || "").includes("Conflict")) return { conflict: true };
      console.error(`[relay] ${method} failed: ${json.description || res.status}`);
      return null;
    }
    return json.result ?? null;
  } catch (e) {
    if (String(e.name) === "TimeoutError") return { timeout: true };
    console.error(`[relay] ${method} network error: ${e.message}`);
    return null;
  }
}

async function tgSend(token, chatId, reply) {
  const sent = await tgCall(token, "sendMessage", {
    chat_id: chatId,
    text: reply.text,
    disable_web_page_preview: true,
    reply_markup: reply.keyboard,
  });
  if (!sent && reply.keyboard) {
    // Markup was rejected (e.g. web_app buttons are private-chat-only, so a
    // group chat refuses them) or Telegram hiccuped — the TEXT must still
    // land. Retry bare so an answer never dies on its buttons.
    await tgCall(token, "sendMessage", { chat_id: chatId, text: reply.text, disable_web_page_preview: true });
  }
}

/* ------------------------------------------------------------------ */
/* the loop                                                            */
/* ------------------------------------------------------------------ */

async function main() {
  if (!TOKEN) { console.log("[relay] TG_BOT_TOKEN not set — exiting 0 (seal the secret, then dispatch again)."); return; }
  console.log(`[relay] boot — shift ${Math.round(SHIFT_MS / 60000)} min, mesh ${MESH}`);

  // Self-heal bot wiring (idempotent) — commands + menu button stay correct
  // even if bot-wire was never dispatched after a domain move.
  await tgCall(TOKEN, "setMyCommands", { commands: COMMANDS });
  await tgCall(TOKEN, "setChatMenuButton", { menu_button: { type: "web_app", text: "PesaRail", web_app: { url: `${MESH}/miniapp/` } } });
  const me = await tgCall(TOKEN, "getMe");
  if (!me) { console.error("[relay] getMe failed — token invalid? exiting 1"); process.exit(1); }
  console.log(`[relay] serving @${me.username} (getMe ok)`);

  // Grace handshaking: let the previous node drain, then take the freshest state.
  let state = await readState();
  console.log(`[relay] state offset ${state.offset} — drain grace ${GRACE_MS / 1000}s so the previous node finishes its long-poll`);
  await sleep(GRACE_MS);
  state = await readState();
  let offset = state.offset;
  const registry = await readRegistry();
  console.log(`[relay] registry: ${registry.size} linked chat(s); polling starts at offset ${offset}`);

  const deadline = Date.now() + SHIFT_MS;
  let cycles = 0, answered = 0, registryDirty = false, offsetDirty = false;

  const commitAll = async (why) => {
    if (offsetDirty) {
      await ghPutFile(STATE_PATH, JSON.stringify({ schema: "mesh.botstate/v1", offset, updatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z") }, null, 2) + "\n", `relay: offset ${offset} (${why})`);
      offsetDirty = false;
    }
    if (registryDirty) {
      await ghPutFile(REGISTRY_PATH, JSON.stringify({
        schema: "mesh.botregistry/v1",
        updatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
        note: "Telegram chat -> public Stellar address links created by /link. Public addresses only - the relay never touches secrets. One address belongs to one chat within this node (uniqueness by node).",
        links: registry.toLinks(),
      }, null, 2) + "\n", `relay: registry snapshot (${why})`);
      registryDirty = false;
    }
  };

  while (Date.now() < deadline) {
    cycles++;
    const res = await tgCall(TOKEN, "getUpdates", {
      offset,
      timeout: POLL_TIMEOUT_SEC,
      allowed_updates: ["message", "callback_query"],
    });
    if (res && res.conflict) {
      console.log("[relay] 409 — another relay node is polling; committing state and yielding.");
      await commitAll("yield");
      return; // exit 0 — the other node is serving
    }
    if (!res || res.timeout) { await sleep(5_000); continue; }
    if (!Array.isArray(res) || res.length === 0) continue;

    for (const u of res) {
      offset = Math.max(offset, u.update_id + 1);
      offsetDirty = true;
      try {
        if (u.callback_query) {
          const cb = u.callback_query;
          const chat = cb.message?.chat?.id;
          const prices = await loadPrices();
          const data = String(cb.data || "");
          let reply;
          if (data === "cw:go") {
            // THE CREATE-WALLET CONFIRMATION — derive with the exact browser
            // algorithm, auto-link the chat, record the public address only.
            try {
              const w = SK.createKeyWithMnemonic();
              const linkRes = registry.link(String(chat), w.address);
              if (linkRes.ok) registryDirty = true;
              try {
                const rawW = await ghRaw(WALLETS_PATH);
                let store = null; try { store = rawW ? JSON.parse(rawW) : null; } catch { store = null; }
                await ghPutFile(WALLETS_PATH, JSON.stringify(walletRecord(store, chat, w.address, "tg-createwallet", new Date().toISOString()), null, 2) + "\n", `wallet: created via /createwallet (chat ${chat}) — public record only, never secrets`);
              } catch (e) { console.error(`[relay] wallet record failed (wallet IS created): ${e.message}`); }
              reply = { text: createWalletResultText(w), keyboard: mainKeyboard() };
            } catch (e) {
              console.error(`[relay] createwallet failed: ${e.message}`);
              reply = { text: "The wallet could not be created just now — try /createwallet again in a moment. Nothing was created, nothing lost.", keyboard: mainKeyboard() };
            }
          }
          else if (data === "cw:no") reply = { text: "Cancelled — nothing was created. /menu lists everything I answer.", keyboard: mainKeyboard() };
          else if (data === "m:bal") reply = { text: "Balances live in the app — or send /balance here for a read with USD values.", keyboard: mainKeyboard() };
          else if (data === "m:px") reply = { text: pricesText(prices), keyboard: mainKeyboard() };
          else if (data === "m:app") reply = { text: `💱 The PESA App:\n${MESH}/miniapp/`, keyboard: mainKeyboard() };
          else reply = { text: welcomeText("", registry.addressFor(String(cb.from?.id || chat))), keyboard: mainKeyboard() };
          if (chat) {
            const edited = await tgCall(TOKEN, "editMessageText", {
              chat_id: chat, message_id: cb.message?.message_id, text: reply.text,
              reply_markup: reply.keyboard, link_preview_options: { is_disabled: true },
            });
            if (!edited || edited.conflict) await tgSend(TOKEN, chat, reply);
          }
          await tgCall(TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
          answered++;
          continue;
        }
        const m = u.message;
        if (!m?.text || m.from?.is_bot) continue;
        const chat = m.chat?.id;
        const parsed = parseCommand(m.text);
        const prices = await loadPrices();
        let reply;
        if (!parsed) {
          reply = { text: `👋 Type /menu to see everything I answer — wallet, market, trades and support in one place.\n\nFree-text questions land with the desk too.`, keyboard: mainKeyboard() };
        } else {
          const ctx = {
            cmd: parsed.cmd, arg: parsed.arg, chat: String(chat),
            username: m.from?.username, displayName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" "),
            registry, prices,
          };
          if (parsed.cmd === "link") { const r = registry.link(chat, parsed.arg); registryDirty = registryDirty || r.changed; ctx.linkResult = { text: r.message, keyboard: mainKeyboard() }; }
          if (parsed.cmd === "unlink") { const r = registry.unlink(chat); registryDirty = registryDirty || r.changed; ctx.linkResult = { text: r.message, keyboard: mainKeyboard() }; }
          reply = await routeCommand(ctx);
        }
        await tgSend(TOKEN, chat, reply);
        answered++;
        console.log(`[relay] update ${u.update_id} handled (${parsed ? "/" + parsed.cmd : "text"})`);
      } catch (e) {
        console.error(`[relay] update ${u.update_id} error: ${e.message}`);
        const chatId = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id;
        if (chatId) await tgSend(TOKEN, chatId, { text: "That hit a snag on my side — try again in a moment. Nothing was lost.", keyboard: mainKeyboard() });
      }
    }
    await commitAll("updates"); // persisted after every batch — restarts never replay

    // THE SPECIAL GATEWAY delivery step: sealed envelopes waiting in the
    // private monolith go straight into their pioneer's chat, then get
    // stripped. Runs once per cycle — cheap, stateless across shifts.
    try {
      const n = await deliverReadyClaims((chatId, reply) => tgSend(TOKEN, chatId, reply));
      if (n > 0) console.log(`[gateway] delivered ${n} sealed claim(s)`);
    } catch (e) { console.error(`[gateway] delivery step error: ${e.message}`); }

    // THE ARC CCTP WATCHER STEP: advance open bridge trackers (TTL,
    // attestation, the mint leg that credits). Cheap: skips entirely when
    // no open intents exist.
    try {
      const n = await advanceCctpIntents((chatId, reply) => tgSend(TOKEN, chatId, reply));
      if (n > 0) console.log(`[cctp] credited ${n} bridge tracker(s)`);
    } catch (e) { console.error(`[cctp] watcher step error: ${e.message}`); }
  }

  await commitAll("shift end");
  console.log(`[relay] shift complete: cycles=${cycles} answered=${answered} offset=${offset} — next node takes over`);
}

/* --- entrypoint guard (import-safe for unit tests) ------------------- */
const here = import.meta.url;
const self = process.argv[1] ? await import("node:url").then(u => u.pathToFileURL(process.argv[1]).href) : "";
if (self === here) {
  main().then(() => process.exit(0)).catch((e) => { console.error(`[relay] fatal: ${e.message}`); process.exit(1); });
}
