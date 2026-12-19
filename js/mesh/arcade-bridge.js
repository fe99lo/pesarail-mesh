/**
 * arcade-bridge.js — the ONE bridge between the games and the PESA rails.
 *
 * THE PROBLEM IT CLOSES (CEO directive): "even when a user link a wallet,
 * there are games which still cannot connect … scores are hard to see … how
 * when one plays they get the PESA reward is not clear — there is no program
 * that identifies the wallet and makes the deposit to those addresses of
 * players."
 *
 * The games ship as self-contained bundles that keep their own store
 * (pesarail.arcade.v2) and answer /api/game/* locally. The geek engine
 * (js/mesh/geek.js) keeps the node link in pesarail.node.v1 and its ledger.
 * Until tonight NOTHING connected them: claims queued "PENDING" forever, the
 * market game demanded re-linking, and settlement never happened.
 *
 * This module — loaded LAST on every game page, so its fetch shim is the
 * outermost — makes the three layers one system, without touching the game
 * bundles:
 *
 *   1. ONE NODE: the geek node link (pesarail.node.v1) is the single source
 *      of wallet identity. It is synced into every game profile
 *      (walletAddress) in both directions, so linking ONCE connects EVERY
 *      game — the market game included — and the link survives reloads.
 *   2. REWARDS THAT LAND: score submissions and reward posts are mirrored
 *      into the geek ledger (per-game, daily-capped) — the same ledger the
 *      miniapp dashboard and the geek engine read.
 *   3. A REAL SETTLEMENT PROGRAM: claiming signs a GEEK1|game|pesa|nonce
 *      claim memo ON-CHAIN (a 0.0000001 XLM payment from the player's own
 *      key to the geek treasury) the moment the key session is active. The
 *      geek engine (scripts/geek-engine.mjs on Actions) sees the memo on the
 *      ledger and pays PESA from the treasury to THE PLAYER'S ADDRESS. The
 *      player's wallet is identified by their own signed claim — custody
 *      stays theirs end to end.
 *   4. SCORES YOU CAN SEE: a per-game table (earned today, unsettled, best
 *      score, claim state) is exposed for the hub page and the dashboard.
 *
 * Failure doors: no key session → the claim memo is still built and copied;
 * no treasury configured → honest "engine armed but treasury not set" note;
 * every answer still returns the underlying game's response plus the bridge
 * fields, so no game flow can break because of the bridge.
 */

const NODE_KEY = "pesarail.node.v1";
const ARCADE_KEY = "pesarail.arcade.v2";

const $ = (id) => document.getElementById(id);

function readJSON(key, fallback = null) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function writeJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

/* ---------------- node link (the ONE identity) ---------------- */

const G_ADDR = /^G[A-Z2-7]{55}$/;
export function linkedAddress() {
  const n = readJSON(NODE_KEY);
  return n && G_ADDR.test(String(n.address || "")) ? n.address : "";
}

/** Link a node address — shared by every game (the link action now WORKS in-game). */
export function linkNode(address, handle) {
  const a = String(address || "").trim().toUpperCase();
  if (!G_ADDR.test(a)) throw new Error("that is not a Stellar address — 56 chars starting with G");
  writeJSON(NODE_KEY, { address: a, linkedAt: new Date().toISOString(), handle: handle || null });
  syncIntoGames(a);
  return a;
}
export function unlinkNode() {
  localStorage.removeItem(NODE_KEY);
  syncIntoGames("");
}

/* ---------------- sync the node into every game profile ---------------- */

/** Push the node address into the arcade store's profile (and clean empty links). */
export function syncIntoGames(address) {
  const store = readJSON(ARCADE_KEY);
  if (!store || !store.profile) return false;
  const a = address || linkedAddress();
  const cur = String(store.profile.walletAddress || "");
  if (cur === a) return false;
  store.profile.walletAddress = a || null;
  return writeJSON(ARCADE_KEY, store);
}

/** Pull an address FROM a game profile into the node link (if the node is empty). */
export function syncFromGames() {
  if (linkedAddress()) return false;
  const store = readJSON(ARCADE_KEY);
  const a = String(store?.profile?.walletAddress || "");
  if (!G_ADDR.test(a)) return false;
  linkNode(a);
  return true;
}

/* ---------------- geek ledger hooks ---------------- */

function geek() { return globalThis.PESARAIL_GEEK || null; }

/** Mirror a game's PESA award into the geek ledger (per-game caps apply). */
export function recordReward(gameKey, pesa) {
  const g = geek();
  if (!g || typeof g.record !== "function") return null;
  if (!(Number(pesa) > 0)) return null;
  try { return g.record(gameKey, Number(pesa)); } catch { return null; }
}

function normalizeGame(gameId) {
  const s = String(gameId || "").split("-")[0].toLowerCase();
  const known = ["runner", "links", "blocks", "market", "catch", "stack"];
  return known.includes(s) ? s : "blocks";
}

/* ---------------- THE SETTLEMENT PROGRAM ---------------- */

let TREASURY = null, TREASURY_AT = 0;
async function treasuryAddress() {
  if (TREASURY !== null && Date.now() - TREASURY_AT < 5 * 60_000) return TREASURY;
  try {
    const j = await (await fetch("/data/geek.json?t=" + Date.now(), { cache: "no-store" })).json();
    TREASURY = /^G[A-Z2-7]{55}$/.test(String(j.treasury || "")) ? j.treasury : "";
  } catch { TREASURY = ""; }
  TREASURY_AT = Date.now();
  return TREASURY;
}

let EX_MOD = null;
async function executor() {
  if (!EX_MOD) EX_MOD = await import("/js/mesh/executor.js");
  return EX_MOD;
}

/**
 * Build the claim memo and — when the key session is active — sign and
 * submit the claim payment right here. This IS the program that identifies
 * the player's wallet and moves the settlement forward: the memo payment is
 * signed by the player's own key, so the engine can trust it and pay PESA.
 */
export async function claimAndSettle() {
  const g = geek();
  if (!g) throw new Error("the geek module is not loaded on this page");
  const address = linkedAddress();
  if (!address) throw new Error("link your node first — claims pay to a linked address");
  const unsettled = g.unsettled ? g.unsettled() : (g.claim ? null : 0);
  const claim = g.claim(); // { memo, pesa, address, game, day, nonce } — throws under min
  const treasury = await treasuryAddress();
  const out = { ok: false, memo: claim.memo, pesa: claim.pesa, address, treasury: treasury || null, unsettled: unsettled ?? claim.pesa };
  if (!treasury) {
    out.needsTreasury = true;
    out.note = `Claim ${claim.pesa} PESA is earned and the memo is ready (${claim.memo}) — the geek treasury is not configured yet, so the engine cannot pay until the CEO sets data/geek.json treasury + GEEK_TREASURY_SECRET. Your earned PESA stays recorded; nothing is lost.`;
    return out;
  }
  const ex = await executor().catch(() => null);
  if (!ex || !ex.sessionActive()) {
    out.needsKey = true;
    out.note = `Claim ${claim.pesa} PESA ready. Unlock your key (miniapp → Home → key card) and tap claim again — the settlement memo ${claim.memo} then signs from YOUR wallet and the engine pays your address.`;
    return out;
  }
  try {
    const res = await ex.send({ destination: treasury, assetCode: "XLM", amount: "0.0000001", memoText: claim.memo });
    if (res.ok) {
      if (typeof g.markSettled === "function") g.markSettled([claim.nonce]);
      out.ok = true;
      out.tx = res.hash;
      out.note = `Claim memo signed on-chain (tx ${String(res.hash).slice(0, 12)}…) — the geek engine will pay ${claim.pesa} PESA to your address ${address.slice(0, 8)}…${address.slice(-4)} within the hour.`;
    } else {
      out.error = res.error || "submission failed";
      out.note = `The claim payment failed: ${out.error}. Your earned PESA stays recorded — try again in a moment.`;
    }
  } catch (e) {
    out.error = String(e.message || e);
    out.note = `The claim payment hit a snag: ${out.error}. Nothing lost — the earned PESA stays recorded.`;
  }
  return out;
}

/* ---------------- per-game score table ---------------- */

/** Merge the game store + geek ledger into one honest table. */
export function scoreTable() {
  const g = geek();
  const store = readJSON(ARCADE_KEY, {});
  const ledger = g && g.ledger ? g.ledger() : [];
  const day = new Date().toISOString().slice(0, 10);
  const games = {};
  const row = (id) => (games[id] ??= { game: id, earnedToday: 0, earnedTotal: 0, unsettled: 0, best: 0, rounds: 0 });
  for (const l of ledger) {
    const r = row(l.game);
    r.earnedTotal = Math.round((r.earnedTotal + l.pesa) * 1e7) / 1e7;
    if (String(l.at).slice(0, 10) === day) r.earnedToday = Math.round((r.earnedToday + l.pesa) * 1e7) / 1e7;
    if (!l.settled) r.unsettled = Math.round((r.unsettled + l.pesa) * 1e7) / 1e7;
  }
  const best = Number(store?.profile?.best ?? 0);
  const rounds = Number(store?.profile?.rounds ?? 0);
  if (best || rounds) { const r = row("blocks"); r.best = Math.max(r.best, best); r.rounds += rounds; }
  const claims = (store?.claims ?? []).filter(c => c.status === "PENDING");
  return {
    address: linkedAddress(),
    linked: !!linkedAddress(),
    games: Object.values(games),
    pendingGameClaims: claims.length,
    claimMin: 25,
  };
}

/* ---------------- the fetch bridge (outermost shim) ---------------- */

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
async function readBody(init) {
  try { return JSON.parse(String(init?.body ?? "{}")); } catch { return {}; }
}

let INSTALLED = false;
export function installFetchBridge() {
  if (INSTALLED) return;
  INSTALLED = true;
  const gameFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    if (!path.startsWith("/api/game/")) return gameFetch(input, init);

    // pull an address from a game profile into an empty node link
    if (path === "/api/game/session") syncFromGames();

    const res = await gameFetch(input, init);

    // --- augment, never break: each branch clones the underlying answer ---
    try {
      if (path === "/api/game/score" && method === "POST" && res.ok) {
        const body = await readBody(init);
        const data = await res.json();
        if (String(body.action ?? "") === "submit" && Number(data.pesaEarned) > 0) {
          const rec = recordReward("blocks", data.pesaEarned);
          if (rec) data.geek = { recorded: rec.pesa, address: linkedAddress() || null, message: `${rec.pesa} PESA mirrored to your geek ledger — claim from the dashboard.` };
          syncIntoGames();
        }
        return jsonResponse(data, res.status);
      }
      if (path === "/api/game/reward" && method === "POST" && res.ok) {
        const body = await readBody(init);
        const data = await res.json();
        const rec = recordReward(normalizeGame(body.gameId), Number(body.totalPesaEarned));
        if (rec) data.geek = { recorded: rec.pesa, address: linkedAddress() || null };
        return jsonResponse(data, res.status);
      }
      if (path === "/api/game/session" && res.ok) {
        const data = await res.json();
        const a = linkedAddress();
        if (a && data?.profile && data.profile.walletAddress !== a) { data.profile.walletAddress = a; }
        return jsonResponse(data, res.status);
      }
      if (path === "/api/game/claim" && method === "POST" && res.ok) {
        const body = await readBody(init);
        const data = await res.json();
        if (String(body.action ?? "") === "claim") {
          // the game queued its internal claim; ALSO build the real geek claim
          try {
            const settlement = await claimAndSettle();
            data.geek = settlement;
          } catch (e) { data.geek = { ok: false, note: String(e.message || e) }; }
        }
        return jsonResponse(data, res.status);
      }
    } catch (e) {
      console.error("[arcade-bridge] augmentation failed (underlying answer preserved):", e);
      // fall through: return the underlying response untouched
    }
    return res;
  };
}

/* ---------------- expose ---------------- */

export function expose() {
  globalThis.PESARAIL_BRIDGE = {
    linkedAddress, linkNode, unlinkNode, syncIntoGames, syncFromGames,
    recordReward, claimAndSettle, scoreTable, treasuryAddress,
  };
}

expose();
