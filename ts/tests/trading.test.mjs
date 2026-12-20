/**
 * trading.test.mjs — the mirror gate: guardrails.js / pools.js / routing.js
 * must agree with the C++ kernel (ops/cpp/book-policy.cpp) on the same
 * inputs, plus live-module smoke checks (imports, math, op shapes).
 *
 * Run: bun test ts/tests/trading.test.mjs
 */
import { test, expect } from "bun:test";
import { auditPair, normalizeBids, sanitizeLevels, walkFill, assess, POLICY, HEALTH } from "../../js/mesh/guardrails.js";
import { quotePool, sharesForDeposit, withdrawProRata, poolSpot, priceRational, poolByPair, RAILS_POOLS, canonicalOrder } from "../../js/mesh/pools.js";

const near = (a, b, eps = 1e-9, what = "") => expect(Math.abs(a - b)).toBeLessThanOrEqual(eps, what);

/* ---------- guardrails mirror vs C++ ---------- */

test("normalizeBids matches the C++ inversion exactly", () => {
  const n = normalizeBids([{ price: 1.3344399, amount: 2.5 }]);
  expect(n.length).toBe(1);
  near(n[0].price, 1 / 1.3344399, 1e-12);
  near(n[0].amount, 2.5 * 1.3344399, 1e-12);
  near(n[0].price * n[0].amount, 2.5, 1e-9, "notional preserved");
});

test("sanitizeLevels drops dust/artifact/sub-notional/band violations like the C++", () => {
  const raw = [
    { price: 1e-7, amount: 50000 },
    { price: 0.76, amount: 100 },
    { price: 2147000000, amount: 1 },
    { price: 0.00005, amount: 1000 },
    { price: 0.76, amount: 0.0001 },
    { price: 4.0, amount: 50 },
    { price: 0.4, amount: 50 },
  ];
  const out = sanitizeLevels(raw, 0.76);
  expect(out.map((x) => x.price).sort()).toEqual([0.4, 0.76]);
});

test("auditPair classifies the real 2026-12-20 PESA/XLM shape as THIN (bid side)", () => {
  const v = auditPair(
    [{ price: 0.76079, amount: 13600.84 }, { price: 0.78, amount: 5000 }],
    [{ price: 1.3344399, amount: 2.5 }],
  );
  expect(v.health).toBe(HEALTH.THIN);
  near(v.bidDepth, 2.5, 1e-9);
  expect(v.note).toContain("bid side is thin");
});

test("auditPair: no bids → ONE_SIDED; crossed → CROSSED; wide spread → DUST_TRAP", () => {
  expect(auditPair([{ price: 0.095, amount: 26822.95 }], []).health).toBe(HEALTH.ONE_SIDED);
  expect(auditPair([{ price: 0.76, amount: 1000 }], [{ price: 0.77, amount: 1000 }], { bidsAreBasePerCounter: false }).health).toBe(HEALTH.CROSSED);
  const wide = auditPair([{ price: 0.90, amount: 1000 }], [{ price: 0.70, amount: 1000 }], { bidsAreBasePerCounter: false });
  expect(wide.health).toBe(HEALTH.DUST_TRAP);
  expect(wide.spreadPct).toBeGreaterThan(10);
});

test("auditPair healthy book: two-sided within policy", () => {
  const v = auditPair(
    [{ price: 0.7608, amount: 13600 }, { price: 0.775, amount: 8000 }],
    [{ price: 0.755, amount: 4000 }, { price: 0.74, amount: 5000 }],
    { bidsAreBasePerCounter: false },
  );
  expect(v.health).toBe(HEALTH.HEALTHY);
});

/* ---------- pool curve mirror vs C++ ---------- */

test("quotePool matches the C++ constant-product numbers", () => {
  const r = quotePool(100000, 7600, 1000);
  expect(r.ok).toBe(true);
  const effIn = 997;
  near(r.out, 7600 - (100000 * 7600) / (100000 + effIn), 1e-9, "exact curve");
  near(r.spotPxBefore, 0.076, 1e-12);
  expect(r.spotPxAfter < r.spotPxBefore).toBe(true); // sell of A pushes price down
  expect(quotePool(0, 100, 1).ok).toBe(false);
  expect(quotePool(100, 0, 1).ok).toBe(false);
  expect(quotePool(100, 100, 0).ok).toBe(false);
  const big = quotePool(100000, 7600, 10000000);
  expect(big.ok).toBe(true);
  expect(big.impactPct).toBeGreaterThan(50);
  expect(big.out).toBeLessThan(7600);
  const f0 = quotePool(100000, 7600, 1000, 0);
  const f30 = quotePool(100000, 7600, 1000, 30);
  expect(f0.out).toBeGreaterThan(f30.out);
});

test("shares and withdrawal are pro-rata", () => {
  near(sharesForDeposit(1000, 76, 100, 500), 50, 1e-12);
  const { outA, outB } = withdrawProRata(1000, 76, 250, 1000);
  near(outA, 250, 1e-12);
  near(outB, 19, 1e-12);
});

/* ---------- honest fill walk ---------- */

test("walkFill: partial fill is reported honestly and the guard refuses", () => {
  const walk = walkFill([{ price: 0.755, amount: 3.336 }], "bid", 200); // 200 PESA into a 3.336 PESA bid
  expect(walk.fullyFilled).toBe(false);
  near(walk.filled, 3.336, 1e-9);
  const g = assess({ side: "bid", sizeBase: 200, audit: auditPair([{ price: 0.76079, amount: 13600 }], [{ price: 1.3344399, amount: 2.5 }]), walk, quoteRate: walk.avgPrice, unitBase: "PESA", unitCounter: "XLM" });
  expect(g.verdict).toBe("refuse");
  expect(g.human.join(" ")).toContain("only absorbs");
});

test("walkFill: full fill at top → ok with worst-case protection", () => {
  const walk = walkFill([{ price: 0.755, amount: 4000 }], "bid", 200);
  expect(walk.fullyFilled).toBe(true);
  near(walk.avgPrice, 0.755, 1e-12);
  const g = assess({ side: "bid", sizeBase: 200, audit: auditPair([{ price: 0.7608, amount: 13600 }], [{ price: 0.755, amount: 4000 }], { bidsAreBasePerCounter: false }), walk, quoteRate: walk.avgPrice, unitBase: "PESA", unitCounter: "XLM" });
  expect(g.verdict).toBe("ok");
  near(walk.worstCase, 200 * 0.755 * 0.98, 1e-9);
});

/* ---------- pools registry ---------- */

test("the five rails pools are exactly the ordered five the CEO named", () => {
  expect(RAILS_POOLS.map((p) => p.pair)).toEqual(["XLM/PESA", "PESA/PUSD", "USDC/PUSD", "PESA/USDC", "PESA/USDT0"]);
});

test("canonicalOrder: native first, then alphanum4 by code, alphanum12 last", () => {
  const PESA = { type: "alphanum4", code: "PESA", issuer: "G" };
  const USDC = { type: "alphanum4", code: "USDC", issuer: "G" };
  const USDT0 = { type: "alphanum12", code: "USDT0", issuer: "G" };
  const XLM = { type: "native" };
  expect(canonicalOrder(XLM, PESA) < 0).toBe(true);
  expect(canonicalOrder(PESA, USDC) < 0).toBe(true);
  expect(canonicalOrder(USDC, USDT0) < 0).toBe(true);
  expect(canonicalOrder(USDT0, PESA) > 0).toBe(true);
});

test("poolByPair refuses unknown pairs honestly", () => {
  expect(() => poolByPair("PESA/BTC")).toThrow(/five pools/);
  expect(poolByPair("PESA/XLM").pair).toBe("XLM/PESA"); // reversed alias resolves
});

test("priceRational: 7-decimal int32-safe rationals, overflow refused", () => {
  expect(priceRational(0.095)).toEqual({ n: 950000, d: 10000000 });
  expect(() => priceRational(1e9)).toThrow(/overflows/);
});

/* ---------- module graph sanity ---------- */

test("every trading module imports cleanly (no cycles, no missing files)", async () => {
  const { smartQuote, quoteLine } = await import("../../js/mesh/routing.js");
  const ex = await import("../../js/mesh/executor.js");
  expect(typeof smartQuote).toBe("function");
  expect(typeof quoteLine).toBe("function");
  expect(typeof ex.swapSmart).toBe("function");
  expect(typeof ex.poolDeposit).toBe("function");
  expect(typeof ex.poolWithdraw).toBe("function");
  expect(ex.PESA_ISSUER).toBe("GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M");
  expect(ex.ASSETS.PESA).toBeDefined();
});
