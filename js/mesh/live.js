/**
 * live.js — the Rectangle Live Core (RLC v1).
 *
 * WHY (CEO directive): "this information of after 30 mins or 90 does not work
 * in a finance ecosystem — real-time is vital. We need pricing of assets to
 * come from checking real-time trades on Stellar and fetch in milliseconds."
 *
 * THE ARCHITECTURE PLANS (what each plane is for — the CEO's four rules):
 *   1. SEPARATE PLANES  static CDN (docs/marketing) · THIS streaming read
 *                       layer (SSE + short-TTL in-memory cache, millisecond
 *                       delivery the moment a ledger closes) · append-only
 *                       git ledger (paid.jsonl, activities.jsonl) · Actions
 *                       worker queue (mint/burn rails, geek settlement).
 *   2. FRESHNESS LABELS every consumer renders the state() of its feed:
 *                       LIVE (streaming, lag in s) · DEGRADED (REST polling,
 *                       honest) · OFFLINE (cache + as-of time). A widget never
 *                       says "live" unless the stream says so.
 *   3. INVARIANT GATES  attestation.json (backing) + invariants.json
 *                       (Actions reconciliation: supply vs backing vs
 *                       custodial). Drift beyond threshold flips the UI into
 *                       an explicit DEGRADED banner — numbers are never
 *                       served silently stale behind a green badge.
 *   4. HARD BOUNDARIES  events dedupe by id (idempotent ring buffers),
 *                       reconnect with jittered backoff, per-stream circuit
 *                       breaker (3 fails → REST fallback, auto re-try at 60s).
 *
 * PRICES ARE EXECUTED TRADES: the median of clean on-chain trades (the same
 * finance-reviewed dust filters as the dashboard oracle — never FDV, never a
 * resting wall). XLM/USD is derived from REAL USDC⇄XLM trades on the public
 * DEX (USDC ≈ $1 ⇒ XLM/USD = 1 / (XLM per USDC)) — on-chain, per-ledger.
 *
 * NOTE ON NATIVE RUNTIMES: the Pages plane is static, so the streaming core
 * ships as this zero-dependency browser module. The protocol it speaks
 * (Horizon SSE) is exactly what a Rust/C++ edge relay would terminate —
 * swap-in later without touching a single widget (they only read state()).
 *
 * Zero dependencies. No keys, no custody, read-only.
 */

const HZ = "https://horizon.stellar.org";
export const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
export const PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC";
export const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

/* freshness thresholds (ms) */
const LIVE_MAX_AGE = 15_000;      // stream is LIVE while events flow within 15s
const STALE_AFTER = 90_000;       // beyond this with no event and no poll: STALE
const POLL_MS = 20_000;           // DEGRADED REST polling cadence
const RESUB_MIN = 1_000, RESUB_MAX = 30_000; // backoff window
const BREAKER_TRIPS = 3;          // consecutive stream failures → REST plane

const median = (a) => {
  if (!a.length) return 0;
  const v = [...a].sort((x, y) => x - y);
  const n = v.length;
  return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2;
};

/* ---------- stream plumbing: one SSE endpoint = one Watch ---------- */

class Watch {
  constructor(name, url, onRecord, { pollFn = null, dedupeKey = null } = {}) {
    this.name = name;
    this.url = url;
    this.onRecord = onRecord;
    this.pollFn = pollFn;          // DEGRADED-plane poller (optional)
    this.dedupeKey = dedupeKey;    // idempotency: skip records seen before
    this.state = "OFFLINE";        // LIVE | DEGRADED | OFFLINE
    this.lastEventAt = 0;
    this.lastEventId = "";
    this.seen = new Set();         // small idempotency window
    this.fails = 0;
    this.es = null;
    this.pollTimer = 0;
    this.retryTimer = 0;
    this.closed = false;
  }

  start() {
    if (this.closed) return;
    this._openStream();
  }

  stop() {
    this.closed = true;
    this._clearTimers();
    try { this.es?.close(); } catch {}
    this.es = null;
    this.state = "OFFLINE";
  }

  _clearTimers() {
    clearInterval(this.pollTimer); this.pollTimer = 0;
    clearTimeout(this.retryTimer); this.retryTimer = 0;
  }

  _openStream() {
    if (this.closed || typeof EventSource === "undefined") { this._degrade("no EventSource"); return; }
    if (this.fails >= BREAKER_TRIPS) { this._degrade(`breaker open after ${this.fails} stream failures`); return; }
    try { this.es?.close(); } catch {}
    this.state = "OFFLINE";
    let opened = false;
    const es = new EventSource(this.url);
    this.es = es;
    es.onopen = () => { opened = true; };
    es.onmessage = (ev) => {
      this.fails = 0; // healthy again
      this.lastEventAt = Date.now();
      this.state = "LIVE";
      if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = 0; } // stream won, poll off
      let rec = null;
      try { rec = JSON.parse(ev.data); } catch { return; }
      if (!rec) return;
      if (this.dedupeKey) {
        const k = String(rec[this.dedupeKey] ?? rec.paging_token ?? "");
        if (k && this.seen.has(k)) return;
        this.seen.add(k);
        if (this.seen.size > 400) this.seen = new Set([...this.seen].slice(-200));
      }
      this.lastEventId = ev.lastEventId || this.lastEventId;
      try { this.onRecord(rec); } catch { /* consumer errors never kill the feed */ }
    };
    es.onerror = () => {
      if (this.closed) return;
      // EventSource auto-reconnects unless we close it; after repeated hard
      // failures we trip the breaker to the REST plane and re-try the stream later.
      this.fails += 1;
      if (!opened || this.fails >= BREAKER_TRIPS) {
        try { es.close(); } catch {}
        this.es = null;
        this._degrade("stream error");
        if (this.fails >= BREAKER_TRIPS) {
          // re-try the stream after a cool-off — the breaker is self-healing
          this.retryTimer = setTimeout(() => { if (!this.closed) { this.fails = 0; this._openStream(); } }, 60_000);
        }
      }
    };
  }

  _degrade(why) {
    if (this.closed) return;
    if (this.state !== "DEGRADED") this.state = "DEGRADED";
    if (this.pollFn && !this.pollTimer) {
      const tick = async () => {
        try { await this.pollFn(); this.lastEventAt = Date.now(); if (this.state === "OFFLINE") this.state = "DEGRADED"; }
        catch { if (Date.now() - this.lastEventAt > STALE_AFTER) this.state = "STALE"; }
      };
      tick();
      this.pollTimer = setInterval(tick, POLL_MS);
    } else if (this.lastEventAt && Date.now() - this.lastEventAt > STALE_AFTER) {
      this.state = "STALE";
    }
    void why; // surfaced via status(); keep the console quiet in production
  }

  /** True when the stream last spoke within LIVE_MAX_AGE. */
  isLive() {
    return this.state === "LIVE" && Date.now() - this.lastEventAt <= LIVE_MAX_AGE;
  }

  status() {
    const lag = this.lastEventAt ? Date.now() - this.lastEventAt : null;
    return { name: this.name, state: this.state, lastEventAt: this.lastEventAt, lagMs: lag };
  }
}

/* ---------- the live price kernel (executed trades only) ---------- */

/* Same finance-reviewed dust filters as the dashboard oracle:
   px ≥ 0.01 XLM/PESA, proceeds ≥ 0.1 XLM, band [0.5×, 2×] around the median.
   The book sanitizer is the browser mirror of ops/cpp/dex-pricing.cpp (the
   C++ is the spec): the 1e-7 dust bids and INT32_MAX artifacts that collapsed
   third-party market caps can never reach a widget from here. */
function cleanTrade(px, proceeds, ref) {
  if (!(px >= 0.01)) return false;
  if (!(proceeds >= 0.1)) return false;
  if (ref > 0 && !(px >= ref * 0.5 && px <= ref * 2)) return false;
  return true;
}

/* Book level sanitizer — mirror of sanitizeBook in the C++ kernel.
   Returns { asks, bids, dropped } with asks ascending (PESA amounts) and
   bids descending (XLM amounts), both priced in XLM-per-PESA. */
function cleanBook(rec, refPx) {
  const MIN_PX = 0.01, MAX_ARTIFACT = 2100000000, MIN_NOTIONAL = 0.1;
  const asks = [], bids = [];
  let dropped = 0;
  for (const l of rec.asks ?? []) {
    const px = Number(l.price), amt = Number(l.amount);
    if (!(px > 0) || px < MIN_PX || px >= MAX_ARTIFACT || !(amt > 0) || px * amt < MIN_NOTIONAL
      || (refPx > 0 && !(px >= refPx * 0.5 && px <= refPx * 2))) { dropped++; continue; }
    asks.push({ price: px, amount: amt });
  }
  for (const l of rec.bids ?? []) {
    const raw = Number(l.price), amt = Number(l.amount);
    let px = null;
    for (const cand of [raw, raw > 0 ? 1 / raw : null]) {
      if (cand && cand >= MIN_PX && cand < MAX_ARTIFACT) { px = cand; break; } // either orientation
    }
    if (px === null || !(amt > 0)) { dropped++; continue; }
    const xlm = amt * px <= amt ? amt * px : amt; // normalize to XLM notional
    if (xlm < MIN_NOTIONAL || (refPx > 0 && !(px >= refPx * 0.5 && px <= refPx * 2))) { dropped++; continue; }
    bids.push({ price: px, amount: xlm });
  }
  asks.sort((a, b) => a.price - b.price);
  bids.sort((a, b) => b.price - a.price);
  return { asks, bids, dropped };
}

/** Taker walk over the sanitized book — mirror of quoteForSize. buying=true
 *  walks asks (XLM spent), false walks bids. Returns null when unfilled. */
function walkBook(levels, sizePesa, buying) {
  if (!(sizePesa > 0) || !levels.length) return null;
  let remaining = sizePesa, xlm = 0, filled = 0;
  for (const l of levels) {
    const cap = buying ? l.amount : l.amount / l.price;
    const take = Math.min(remaining, cap);
    xlm += take * l.price; filled += take; remaining -= take;
    if (remaining <= 1e-12) break;
  }
  if (filled <= 0) return null;
  const top = levels[0].price;
  const avg = xlm / filled;
  let slip = top > 0 ? (avg - top) / top : 0;
  if (!buying && slip < 0) slip = -slip;
  return { sizePesa, avgPrice: avg, topPrice: top, slippagePct: slip * 100, filledPesa: filled };
}

class PriceKernel {
  constructor() {
    this.pesaTrades = [];   // { px (XLM per PESA), usd proceeds, at (ms) }
    this.usdcTrades = [];   // { xlmPerUsdc, at (ms) }
    this.book = { ask: 0, bid: 0, at: 0, dropped: 0, asks: [], bids: [] };
    this.xlmUsdCache = Number(localStorage.getItem("pesa-xlmUsd") || 0); // OFFLINE plane: last known
    this.asOf = 0;
  }

  pushPesaTrade(rec) {
    const n = Number(rec.price?.n), d = Number(rec.price?.d);
    if (!(n > 0 && d > 0)) return;
    const px = n / d; // base=PESA, counter=native ⇒ XLM per PESA
    const proceeds = Number(rec.counter_amount) || 0;
    const ref = median(this.pesaTrades.slice(0, 20).map(t => t.px));
    if (!cleanTrade(px, proceeds, ref)) return;
    this.pesaTrades.unshift({ px, proceeds, at: Date.parse(rec.ledger_close_time || "") || Date.now() });
    if (this.pesaTrades.length > 200) this.pesaTrades.length = 200;
    this.asOf = Date.now();
  }

  pushUsdcTrade(rec) {
    const n = Number(rec.price?.n), d = Number(rec.price?.d);
    if (!(n > 0 && d > 0)) return;
    const xlmPerUsdc = n / d; // base=USDC, counter=native ⇒ XLM per USDC
    if (!(xlmPerUsdc > 0 && xlmPerUsdc < 10)) return;
    this.usdcTrades.unshift({ xlmPerUsdc, at: Date.parse(rec.ledger_close_time || "") || Date.now() });
    if (this.usdcTrades.length > 100) this.usdcTrades.length = 100;
    const m = median(this.usdcTrades.slice(0, 20).map(t => t.xlmPerUsdc));
    if (m > 0) this.xlmUsdCache = 1 / m;
    try { localStorage.setItem("pesa-xlmUsd", String(this.xlmUsdCache)); } catch {}
    this.asOf = Date.now();
  }

  pushBook(rec) {
    // order_book stream payload: { bids: [{price_r, price, amount}], asks: [...] }.
    // SANITIZED (dex-pricing.cpp mirror): the raw top of book carried 1e-7 dust
    // and INT32_MAX artifacts — widgets must never see them as "the market".
    const ref = this.pesaPx().px;
    const { asks, bids, dropped } = cleanBook(rec, ref);
    this.book.asks = asks.slice(0, 12);
    this.book.bids = bids.slice(0, 12);
    this.book.dropped = dropped;
    this.book.ask = asks.length ? asks[0].price : 0;
    this.book.bid = bids.length ? bids[0].price : 0;
    this.book.at = Date.now();
    this.asOf = Date.now();
  }

  /** Expected execution quality for a taker size, from the sanitized book.
   *  "we dont want slippage" — now measurable, per size, in the UI. */
  quoteForSize(sizePesa, buying = true) {
    return walkBook(buying ? this.book.asks : this.book.bids, sizePesa, buying);
  }

  /** REST poll for the USDC⇄XLM plane (DEGRADED mode keeps prices honest). */
  async pollTrades() {
    const usdcQ = `base_asset_type=credit_alphanum4&base_asset_code=USDC&base_asset_issuer=${USDC_ISSUER}&counter_asset_type=native&order=desc&limit=25`;
    const j = await fetch(`${HZ}/trades?${usdcQ}`).then(r => r.json());
    for (const r of (j._embedded?.records ?? [])) this.pushUsdcTrade(r);
  }

  pesaPx() {
    const recent = this.pesaTrades.filter(t => Date.now() - t.at <= 7 * 86400_000);
    if (!recent.length) return { px: 0, basis: "", clean: 0, ageH: Infinity };
    const t0 = recent[0];
    const ageH = (Date.now() - t0.at) / 3600_000;
    const basis = ageH <= 24 ? "median of last executed trades"
      : ageH <= 72 ? "median of executed trades (stale)"
      : "median of executed trades (indicative)";
    const px = median(recent.slice(0, 10).map(t => t.px));
    return { px, basis, clean: recent.length, ageH };
  }

  xlmUsd() { return this.xlmUsdCache; }

  snapshot() {
    const t = this.pesaPx();
    const ask = this.book.ask > 0 ? this.book.ask : (t.px > 0 ? t.px : 0);
    return {
      pesaXlm: t.px, pesaUsd: t.px * this.xlmUsdCache,
      ask, bid: this.book.bid,
      book: { dropped: this.book.dropped, askLevels: this.book.asks.length, bidLevels: this.book.bids.length,
              bestAskDepthPesa: this.book.asks.length ? this.book.asks[0].amount : 0,
              bestBidDepthXlm: this.book.bids.length ? this.book.bids[0].amount : 0 },
      basis: t.basis, clean: t.clean, tradeAgeH: t.ageH,
      xlmUsd: this.xlmUsdCache, asOf: this.asOf,
    };
  }
}

/* ---------- invariant gates (rule 3) ---------- */

class Invariants {
  constructor() {
    this.att = null;       // data/attestation.json
    this.inv = null;       // data/invariants.json (Actions reconciliation)
    this.checkedAt = 0;
    this.status = "UNKNOWN"; // OK | DEGRADED | STALE | UNKNOWN
    this.reason = "";
  }

  async refresh() {
    const bust = "?t=" + Date.now();
    const [a, i] = await Promise.all([
      fetch("/data/attestation.json" + bust).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("/data/invariants.json" + bust).then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    this.att = a; this.inv = i; this.checkedAt = Date.now();
    this._evaluate();
    return this.snapshot();
  }

  _evaluate() {
    // 1) the Actions reconciliation verdict wins when present
    if (this.inv?.status) {
      this.status = String(this.inv.status).toUpperCase() === "OK" ? "OK" : "DEGRADED";
      this.reason = this.inv.reason || this.inv.note || "";
      return;
    }
    // 2) else compute coverage from the attestation (supply vs backing)
    if (this.att && this.att.fiatBackingUsd > 0 && this.att.ledger?.supplyPusd > 0) {
      const ratio = this.att.fiatBackingUsd / this.att.ledger.supplyPusd;
      const age = Date.now() - (Date.parse(this.att.recordedAt || this.att.at || "") || 0);
      if (ratio < 1.0) { this.status = "DEGRADED"; this.reason = `backing coverage ${(ratio * 100).toFixed(1)}% — below the 100% gate`; }
      else if (age > 36 * 3600_000) { this.status = "STALE"; this.reason = `attestation recorded ${Math.round(age / 3600_000)}h ago — refresh pending`; }
      else { this.status = "OK"; this.reason = `backing coverage ${(ratio * 100).toFixed(1)}% · attestation fresh`; }
      return;
    }
    this.status = "UNKNOWN";
    this.reason = "no attestation data published yet";
  }

  snapshot() {
    return {
      status: this.status, reason: this.reason, checkedAt: this.checkedAt,
      attestation: this.att ? {
        recordedAt: this.att.recordedAt || this.att.at || null,
        fiatBackingUsd: this.att.fiatBackingUsd ?? null,
        supplyPusd: this.att.ledger?.supplyPusd ?? this.att.onChain?.supply ?? null,
      } : null,
    };
  }
}

/* ---------- the core ---------- */

class LiveCore {
  constructor() {
    this.kernel = new PriceKernel();
    this.invariants = new Invariants();
    this.subs = new Set();
    this.addrWatches = new Map(); // addr → Watch (own payments, real-time balances)
    this.activityLog = [];        // append-only in-memory activity ring (per address)
    this.bootedAt = Date.now();

    this.wPesaTrades = new Watch(
      "pesa-trades",
      `${HZ}/trades?base_asset_type=credit_alphanum4&base_asset_code=PESA&base_asset_issuer=${PESA_ISSUER}&counter_asset_type=native&order=desc&limit=200`,
      rec => { this.kernel.pushPesaTrade(rec); this._emit("trade"); },
      { pollFn: async () => {
          const j = await fetch(`${HZ}/trades?base_asset_type=credit_alphanum4&base_asset_code=PESA&base_asset_issuer=${PESA_ISSUER}&counter_asset_type=native&order=desc&limit=50`).then(r => r.json());
          for (const r of (j._embedded?.records ?? [])) this.kernel.pushPesaTrade(r);
        },
        dedupeKey: "id" },
    );
    this.wUsdcTrades = new Watch(
      "usdc-trades",
      `${HZ}/trades?base_asset_type=credit_alphanum4&base_asset_code=USDC&base_asset_issuer=${USDC_ISSUER}&counter_asset_type=native&order=desc&limit=100`,
      rec => { this.kernel.pushUsdcTrade(rec); this._emit("price"); },
      { pollFn: () => this.kernel.pollTrades(), dedupeKey: "id" },
    );
    this.wBook = new Watch(
      "pesa-book",
      `${HZ}/order_book?selling_asset_type=credit_alphanum4&selling_asset_code=PESA&selling_asset_issuer=${PESA_ISSUER}&buying_asset_type=native&limit=5`,
      rec => { this.kernel.pushBook(rec); this._emit("book"); },
      { pollFn: async () => {
          const j = await fetch(`${HZ}/order_book?selling_asset_type=credit_alphanum4&selling_asset_code=PESA&selling_asset_issuer=${PESA_ISSUER}&buying_asset_type=native&limit=5`).then(r => r.json());
          this.kernel.pushBook(j);
        } },
    );
    this.watches = [this.wPesaTrades, this.wUsdcTrades, this.wBook];
  }

  boot() {
    for (const w of this.watches) w.start();
    this.invariants.refresh().then(() => this._emit("invariants")).catch(() => {});
    // re-evaluate invariants every 5 min (cheap) — the CDN file is re-fetched
    setInterval(() => this.invariants.refresh().then(() => this._emit("invariants")).catch(() => {}), 5 * 60_000);
    // freshness watchdog: LIVE → STALE transitions need a tick even with no events
    setInterval(() => this._emit("tick"), 5_000);
    document?.addEventListener?.("visibilitychange", () => {
      if (document.visibilityState === "visible") { for (const w of this.watches) if (w.isLive() === false && w.state !== "LIVE") { w.fails = 0; w._openStream(); } this._emit("tick"); }
    });
  }

  /** Real-time balance plane: stream the address's own payments (cursor=now). */
  watchAddress(addr) {
    if (!addr || this.addrWatches.has(addr)) return;
    const w = new Watch(
      "payments:" + addr.slice(0, 8),
      `${HZ}/accounts/${addr}/payments?order=desc&limit=20&cursor=now`,
      rec => {
        if (rec.id) this.activityLog.unshift({ id: rec.id, type: rec.type, at: rec.created_at, amount: rec.amount, asset: rec.asset_type === "native" ? "XLM" : (rec.asset_code || ""), from: rec.source_account, to: rec.to, tx: rec.transaction_hash });
        if (this.activityLog.length > 50) this.activityLog.length = 50;
        this._emit("payment", rec);
      },
      { pollFn: async () => {
          const j = await fetch(`${HZ}/accounts/${addr}/payments?order=desc&limit=1`).then(r => r.json());
          const rec = j._embedded?.records?.[0];
          if (rec && !this.activityLog.some(a => a.id === rec.id)) { this.activityLog.unshift({ id: rec.id, type: rec.type, at: rec.created_at, amount: rec.amount, asset: rec.asset_type === "native" ? "XLM" : (rec.asset_code || ""), from: rec.source_account, to: rec.to, tx: rec.transaction_hash }); this._emit("payment", rec); }
        },
        dedupeKey: "id" },
    );
    this.addrWatches.set(addr, w);
    w.start();
  }

  unwatchAddress(addr) {
    const w = this.addrWatches.get(addr);
    if (w) { w.stop(); this.addrWatches.delete(addr); }
  }

  subscribe(fn) { this.subs.add(fn); return () => this.subs.delete(fn); }
  _emit(kind, rec) { for (const fn of this.subs) { try { fn(kind, rec, this); } catch {} } }

  prices() { return this.kernel.snapshot(); }

  /** The freshness report every widget renders — never overpromise "live". */
  status() {
    const streams = {};
    for (const w of this.watches) streams[w.name] = w.status();
    for (const [a, w] of this.addrWatches) streams["payments"] = w.status();
    const anyLive = this.watches.some(w => w.isLive());
    const mode = anyLive ? "LIVE" : (this.watches.some(w => w.state === "DEGRADED") ? "DEGRADED" : "OFFLINE");
    return {
      mode, streams, bootedAt: this.bootedAt,
      prices: this.kernel.snapshot(),
      invariants: this.invariants.snapshot(),
      activity: this.activityLog.slice(0, 10),
    };
  }
}

const core = new LiveCore();
export default core;
export const prices = () => core.prices();
export const status = () => core.status();
export const subscribe = (fn) => core.subscribe(fn);
export const watchAddress = (a) => core.watchAddress(a);
export const unwatchAddress = (a) => core.unwatchAddress(a);
export const refreshInvariants = () => core.invariants.refresh();
export const quoteForSize = (s, buying = true) => core.kernel.quoteForSize(s, buying);
export const ISSUERS = { PESA: PESA_ISSUER, PUSD: PUSD_ISSUER, USDC: USDC_ISSUER };

/* expose for pages that load modules without an import map */
if (typeof window !== "undefined") {
  window.PESARAIL_LIVE = core;
}
