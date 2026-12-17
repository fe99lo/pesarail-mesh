/**
 * geek.ts — the GEEK engine (client side): the rail between play and payout.
 *
 * WHAT IT IS
 *   One engine for every game on the site. A visitor links an address ONCE
 *   (a node) — the geek links that address to every game they play, tracks
 *   every PESA earned with honest per-game/day caps, and settles rewards onto
 *   the chain. If an address is already linked to a node, games NEVER create
 *   a wallet for the player — they play under the linked address directly
 *   (the old stealth-wallet flow stays only for truly unlinked players).
 *
 * HOW IT TALKS TO THE CHAIN (serverless, by design)
 *   The site is static; nothing here can hold a treasury key. Claims travel
 *   on the public ledger itself: a settled claim is a user-signed 0.0000001
 *   XLM payment TO the geek treasury whose MEMO carries the claim
 *   (GEEK1|addr|game|pesa|day|nonce). The geek engine (a GitHub Actions job)
 *   reads that stream, applies the guards, and pays PESA from the treasury.
 *   The ledger IS the message bus; every step is public and verifiable.
 */

const NODE_KEY = "pesarail.node.v1";
const LEDGER_KEY = "pesarail.geek.ledger.v1";

export interface NodeLink {
  address: string;
  linkedAt: string;
  handle?: string;
}

export interface LedgerEntry {
  at: string;
  game: string;
  pesa: number;
  settled: boolean;
  nonce: string;
}

export interface GeekConfig {
  /** Reward rates per game, PESA per unit of score/round (honest defaults). */
  rates: Record<string, { perScore: number; dailyCapPesa: number; minClaim: number }>;
  /** Memo protocol version. */
  claimVersion: "GEEK1";
}

export const DEFAULT_GEEK_CONFIG: GeekConfig = {
  rates: {
    runner: { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 },
    links: { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 },
    blocks: { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 },
    market: { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 },
    catch: { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 },
    stack: { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 },
  },
  claimVersion: "GEEK1",
};

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function nonce(): string {
  // Non-secret uniqueness only — Date + counter + Math.random is fine here.
  return Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
}

/* ── node linking ─────────────────────────────────────────────── */

const G_RE = /^G[A-Z2-7]{55}$/;

export function linkedAddress(): string {
  try {
    const raw = localStorage.getItem(NODE_KEY);
    if (!raw) return "";
    const link = JSON.parse(raw) as NodeLink;
    if (link && G_RE.test(link.address)) return link.address;
    return "";
  } catch {
    return "";
  }
}

export function linkNode(address: string, handle?: string): NodeLink {
  const a = String(address || "").trim().toUpperCase();
  if (!G_RE.test(a)) throw new Error("that is not a Stellar address — 56 chars starting with G");
  const link: NodeLink = { address: a, linkedAt: new Date().toISOString(), handle };
  localStorage.setItem(NODE_KEY, JSON.stringify(link));
  return link;
}

export function unlinkNode(): void {
  localStorage.removeItem(NODE_KEY);
}

export function isNodeLinked(): boolean {
  return linkedAddress() !== "";
}

/* ── earning ledger ───────────────────────────────────────────── */

export function ledger(): LedgerEntry[] {
  try {
    const raw = localStorage.getItem(LEDGER_KEY);
    const arr = raw ? (JSON.parse(raw) as LedgerEntry[]) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveLedger(entries: LedgerEntry[]): void {
  localStorage.setItem(LEDGER_KEY, JSON.stringify(entries.slice(-500)));
}

/** Record PESA earned in a game (un-settled until claimed). Applies daily caps. */
export function recordEarned(game: string, pesa: number): LedgerEntry | null {
  if (!(pesa > 0)) return null;
  const addr = linkedAddress();
  const cfg = DEFAULT_GEEK_CONFIG.rates[game] ?? { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 };
  const day = today();
  const earnedToday = ledger()
    .filter((e) => e.at.slice(0, 10) === day && e.game === game)
    .reduce((s, e) => s + e.pesa, 0);
  const allowed = Math.max(0, Math.min(pesa, cfg.dailyCapPesa - earnedToday));
  if (allowed <= 0) return null;
  const entry: LedgerEntry = { at: new Date().toISOString(), game, pesa: Math.round(allowed * 1e7) / 1e7, settled: false, nonce: nonce() };
  const next = ledger();
  next.push(entry);
  saveLedger(next);
  return entry;
}

export function earnedToday(): number {
  const day = today();
  return Math.round(ledger().filter((e) => e.at.slice(0, 10) === day).reduce((s, e) => s + e.pesa, 0) * 1e7) / 1e7;
}

export function earnedTotal(): number {
  return Math.round(ledger().reduce((s, e) => s + e.pesa, 0) * 1e7) / 1e7;
}

export function unsettled(): LedgerEntry[] {
  return ledger().filter((e) => !e.settled);
}

/* ── claims ───────────────────────────────────────────────────── */

export interface ClaimMemo {
  memo: string;
  address: string;
  game: string;
  pesa: number;
  day: string;
  nonce: string;
}

/** Build the claim memo (28-byte Stellar text memo limit enforced). */
export function buildClaimMemo(entries: LedgerEntry[]): ClaimMemo {
  const addr = linkedAddress();
  if (!addr) throw new Error("link an address first — claims pay to a linked node");
  const game = entries.length === 1 ? entries[0].game : "multi";
  const pesa = Math.round(entries.reduce((s, e) => s + e.pesa, 0) * 1e7) / 1e7;
  const cfg = DEFAULT_GEEK_CONFIG.rates[game] ?? { perScore: 0.002, dailyCapPesa: 50, minClaim: 25 };
  if (pesa < cfg.minClaim) throw new Error(`minimum claim is ${cfg.minClaim} PESA (you have ${pesa})`);
  const n = nonce().slice(0, 6);
  // GEEK1|Gfirst4Glast4|game|pesa|day|nonce — compact, <= 28 bytes
  const memo = `GEEK1|${game.slice(0, 6)}|${pesa}|${n}`;
  if (new TextEncoder().encode(memo).length > 28) throw new Error("claim memo overflow");
  return { memo, address: addr, game, pesa, day: today(), nonce: n };
}

/** Mark entries settled (after the engine pays — engine hash provided). */
export function markSettled(nonces: string[]): void {
  const next = ledger();
  for (const e of next) if (nonces.includes(e.nonce)) e.settled = true;
  saveLedger(next);
}

/* ── the game-flow law: linked nodes never get surprise wallets ── */

/**
 * Fetch shim installed BEFORE any game bundle loads. The old game shim
 * (bonus.js) answers /api/game/* with a device-only profile that pretends no
 * wallet exists and asks the dead rail to create one. With a linked node, the
 * geek answers those calls first: the session profile carries the player's
 * real address, no wallet is created, and reward posts land in the geek
 * ledger instead of a dead endpoint.
 */
export function installFetchShim(): void {
  const orig = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (!path.startsWith("/api/game/")) return orig(input as never, init);

    const json = (obj: unknown, status = 200): Response =>
      new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

    const addr = linkedAddress();
    // Session: with a node link, the profile IS the linked address — no wallet creation.
    if (path === "/api/game/session" && (method === "GET" || method === "POST")) {
      if (addr) return json({ ok: true, created: false, linked: true, profile: geekProfile(addr) });
      // unlinked players pass through to the game's own shim (its onboarding is unchanged)
      return orig(input as never, init);
    }
    if (path === "/api/game/reward" && method === "POST") {
      let body: { totalPesaEarned?: number; gameId?: string } = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as { totalPesaEarned?: number; gameId?: string };
      } catch {}
      const game = String(body.gameId ?? "catch").split("-")[0];
      const pesa = Number(body.totalPesaEarned ?? 0);
      const entry = recordEarned(game, pesa);
      if (entry) {
        return json({ ok: true, message: `Geek engine recorded ${entry.pesa} PESA earned in ${game}. Claim from your dashboard.`, pesa: entry.pesa, address: addr || null });
      }
      return json({ ok: true, message: "Daily cap reached for this game — come back tomorrow.", pesa: 0, address: addr || null });
    }
    if (path === "/api/game/claim" && method === "POST") {
      let body: { action?: string; pesa?: number } = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as { action?: string; pesa?: number };
      } catch {}
      if (!addr) return json({ ok: false, error: "link your address first — open the wallet page and link a node" }, 400);
      if (body.action === "claim") {
        const pending = unsettled();
        try {
          const claim = buildClaimMemo(pending);
          return json({
            ok: true,
            claim,
            message: `Claim built — ${claim.pesa} PESA. Settle it from your dashboard: the claim memo is signed from your wallet to the geek treasury.`,
            claimMemo: claim.memo,
            unsettled: pending.reduce((s, e) => s + e.pesa, 0),
          });
        } catch (err) {
          return json({ ok: false, error: (err as Error).message }, 400);
        }
      }
      return orig(input as never, init);
    }
    return orig(input as never, init);
  };
}

function geekProfile(address: string): Record<string, unknown> {
  return {
    handle: "node-player",
    pesa: earnedTotal(),
    xp: Math.floor(earnedTotal()),
    streakCount: 0,
    season: new Date().getFullYear(),
    tradeCount: 0,
    walletHandle: "linked-node",
    walletAddress: address,
    claimedPesaTotal: 0,
    best: 0,
    seasonBest: 0,
    rounds: 0,
    city: "nairobi",
    lastStreakDay: -1,
    earnedTodayPesa: earnedToday(),
    earnedTodayDay: today(),
  };
}

/* ── dashboard widget surface ─────────────────────────────────── */

/** Everything a page needs to render the geek card (address, earnings, pending claim). */
export function dashboardSnapshot(): {
  address: string;
  linked: boolean;
  today: number;
  total: number;
  unsettled: number;
  minClaim: number;
} {
  const pending = unsettled().reduce((s, e) => s + e.pesa, 0);
  return {
    address: linkedAddress(),
    linked: linkedAddress() !== "",
    today: earnedToday(),
    total: earnedTotal(),
    unsettled: Math.round(pending * 1e7) / 1e7,
    minClaim: DEFAULT_GEEK_CONFIG.rates.multi?.minClaim ?? 25,
  };
}

/** Global API for page glue (widgets, miniapp, wallet page). */
export function expose(): void {
  const api = {
    link: linkNode,
    unlink: unlinkNode,
    address: linkedAddress,
    linked: isNodeLinked,
    snapshot: dashboardSnapshot,
    record: recordEarned,
    ledger,
    claim: () => {
      const pending = unsettled();
      const claim = buildClaimMemo(pending);
      return claim;
    },
    markSettled,
    installShim: installFetchShim,
    config: DEFAULT_GEEK_CONFIG,
  };
  (globalThis as unknown as Record<string, unknown>).PESARAIL_GEEK = api;
}

// Auto-expose on load so any page that imports geek.js has the engine ready.
expose();
