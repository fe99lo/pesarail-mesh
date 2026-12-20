/**
 * book-policy-tests.cpp — unit tests for the four-area trading policy kernel.
 *
 * Discipline: test and retest. Run:
 *   g++ -O2 -std=c++17 -Wall -Wextra -o book-policy-test \
 *     ops/cpp/book-policy.cpp ops/cpp/book-policy-tests.cpp ops/cpp/dex-pricing.cpp
 *   ./book-policy-test
 *
 * The C++ is the spec — every mirror (relay.py, guardrails.js, routing.js,
 * pools.js) must agree with these numbers.
 */
#include "book-policy.h"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <limits>

using namespace rectangle;

static int g_checks = 0;
#define CHECK(cond) do { ++g_checks; if (!(cond)) { \
    std::printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond); \
    std::exit(1); } } while (0)
#define CHECK_NEAR(a, b, eps) do { ++g_checks; if (std::fabs((a) - (b)) > (eps)) { \
    std::printf("FAIL %s:%d  %s=%.10f vs %.10f\n", __FILE__, __LINE__, #a, (double)(a), (double)(b)); \
    std::exit(1); } } while (0)

/* ---------------- book hygiene ---------------- */

static void test_normalizeBids() {
    // Horizon bid: 1.3344399 PESA per XLM, 2.5 XLM on the level (real 2026-12 book)
    std::vector<PLevel> raw = { { 1.3344399, 2.5 } };
    std::vector<PLevel> n = normalizeBids(raw);
    CHECK(n.size() == 1);
    CHECK_NEAR(n[0].price, 1.0 / 1.3344399, 1e-12);   // 0.7494 XLM per PESA
    CHECK_NEAR(n[0].amount, 2.5 * 1.3344399, 1e-12);  // 3.336 PESA base
    CHECK_NEAR(n[0].price * n[0].amount, 2.5, 1e-9);  // notional preserved in counter units
    // zero/negative prices are dropped, not inverted
    std::vector<PLevel> bad = { { 0.0, 100.0 }, { -1.0, 100.0 }, { 2.0, 10.0 } };
    CHECK(normalizeBids(bad).size() == 1);
}

static void test_sanitizeLevels() {
    std::vector<PLevel> raw = {
        { 1e-7,    50000.0 },   // dust print — dropped
        { 0.76,    100.0 },     // sane
        { 2147000000.0, 1.0 },  // INT32_MAX artifact — dropped
        { 0.00005, 1000.0 },    // below MIN_SANE_PX — dropped
        { 0.76,    0.0001 },    // notional 0.000076 < 0.1 — dropped
        { 4.0,     50.0 },      // outside band vs ref 0.76 (2.0×) — dropped
        { 0.4,     50.0 },      // band edge 0.5× — kept
        { std::nan(""), 10.0 }, // nan — dropped
    };
    auto out = sanitizeLevels(raw, 0.76, 0.01);
    CHECK(out.size() == 2);
    // insertion order preserved — auditPair does the sorting
    CHECK_NEAR(out[0].price, 0.76, 1e-12);
    CHECK_NEAR(out[1].price, 0.4, 1e-12);
}

static void test_auditPair_healthy() {
    RawSide asks; asks.bidOrientation = false;
    asks.levels = { { 0.7608, 13600.0 }, { 0.7750, 8000.0 } };
    RawSide bids; bids.bidOrientation = false; // already normalized (counter-per-base)
    bids.levels = { { 0.7550, 4000.0 }, { 0.7400, 5000.0 } };
    PairVerdict v = auditPair(asks, bids);
    CHECK(v.health == BookHealth::HEALTHY);
    CHECK_NEAR(v.bestAsk, 0.7608, 1e-12);
    CHECK_NEAR(v.bestBid, 0.7550, 1e-12);
    CHECK(v.spreadPct > 0 && v.spreadPct < 10.0);
    CHECK(v.bidDepthCounter > 5.0 && v.askDepthCounter > 5.0);
}

static void test_auditPair_dustTrap_oneBid() {
    // The real 2026-12-20 PESA/XLM shape: deep asks, ONE 2.5 XLM bid.
    RawSide asks; asks.bidOrientation = false;
    asks.levels = { { 0.76079, 13600.84 }, { 0.78, 5000.0 } };
    RawSide bids; bids.bidOrientation = true;
    bids.levels = { { 1.3344399, 2.5 } };   // Horizon orientation: PESA per XLM
    PairVerdict v = auditPair(asks, bids);
    CHECK(v.health == BookHealth::THIN);
    CHECK_NEAR(v.bidDepthCounter, 2.5, 1e-9); // counter notional of the bid side
    CHECK(v.note.find("bid side is thin") != std::string::npos);
    // ask side thin, bids deep → note names the ask side
    RawSide asks3; asks3.bidOrientation = false;
    asks3.levels = { { 0.76079, 2.0 } };    // 1.52 counter units on the ask
    RawSide bids3; bids3.bidOrientation = false;
    bids3.levels = { { 0.74, 4000.0 } };
    PairVerdict v3 = auditPair(asks3, bids3);
    CHECK(v3.health == BookHealth::THIN);
    CHECK(v3.note.find("ask side is thin") != std::string::npos);
}

static void test_auditPair_noBids() {
    RawSide asks; asks.bidOrientation = false;
    asks.levels = { { 0.095, 26822.95 } };  // real PESA/USDC ask wall
    RawSide bids; bids.bidOrientation = true; bids.levels = {};
    PairVerdict v = auditPair(asks, bids);
    CHECK(v.health == BookHealth::ONE_SIDED);
    CHECK(v.bestBid == 0);
}

static void test_auditPair_crossed() {
    RawSide asks; asks.bidOrientation = false;
    asks.levels = { { 0.76, 1000.0 } };
    RawSide bids; bids.bidOrientation = false;
    bids.levels = { { 0.77, 1000.0 } };     // bid above ask
    PairVerdict v = auditPair(asks, bids);
    CHECK(v.health == BookHealth::CROSSED);
}

static void test_auditPair_wideSpread() {
    RawSide asks; asks.bidOrientation = false;
    asks.levels = { { 0.90, 1000.0 } };
    RawSide bids; bids.bidOrientation = false;
    bids.levels = { { 0.70, 1000.0 } };     // 25% spread
    PairVerdict v = auditPair(asks, bids);
    CHECK(v.health == BookHealth::DUST_TRAP);
    CHECK(v.spreadPct > 10.0);
}

/* ---------------- direction-aware routing ---------------- */

static void test_electRoute() {
    RouteQuote book, pool, multi;
    book.ok = true;  book.destAmount = 100.0; book.pool = false; book.op = "strict_send";
    pool.ok = true;  pool.destAmount = 100.0; pool.pool = true;  pool.op = "pool";      // tie → book wins
    multi.ok = true; multi.destAmount = 101.5; multi.pool = false; multi.op = "strict_receive";
    RouteQuote w = electRoute(book, pool, multi);
    CHECK(w.destAmount == 101.5 && w.op == "strict_receive");
    // tie → book beats pool
    RouteQuote w2 = electRoute(pool, book, RouteQuote{});
    CHECK(!w2.pool && w2.op == "strict_send");
    // invalid quote (dust class) never wins
    RouteQuote dust; dust.ok = true; dust.destAmount = 1e-9; dust.pool = false;
    RouteQuote w3 = electRoute(dust, book, RouteQuote{});
    CHECK(w3.destAmount == 100.0);
    // all refuse → honest refusal, never a silent empty win
    RouteQuote none = electRoute(RouteQuote{}, RouteQuote{}, RouteQuote{});
    CHECK(!none.ok && !none.refuseReason.empty());
    // garbage (nan/zero) is skipped
    RouteQuote nanQ; nanQ.ok = true; nanQ.destAmount = std::nan("");
    RouteQuote w4 = electRoute(nanQ, book, RouteQuote{});
    CHECK(w4.destAmount == 100.0);
}

/* ---------------- constant-product pool ---------------- */

static void test_quotePool() {
    PoolQuoteResult r = quotePool(100000.0, 7600.0, 1000.0); // PESA/XLM-shaped reserves
    CHECK(r.ok);
    // x·y = k with 0.3% fee: effIn = 997, out = 7600 - 760000000/(100000+997)
    const double effIn = 997.0;
    const double expect = 7600.0 - (100000.0 * 7600.0) / (100000.0 + effIn);
    CHECK_NEAR(r.out, expect, 1e-9);
    CHECK(r.out > 0 && r.out < 7600.0);
    CHECK(r.impactPct > 0);
    // inA is a SELL of the base (A) — base price in counter falls after the trade
    CHECK(r.spotPxAfter < r.spotPxBefore);
    // zero reserves refuse honestly
    CHECK(!quotePool(0, 100, 1).ok);
    CHECK(!quotePool(100, 0, 1).ok);
    CHECK(!quotePool(100, 100, 0).ok);
    CHECK(!quotePool(100, 100, std::nan("")).ok);
    // huge trade → impact large, out bounded by reserveB
    PoolQuoteResult big = quotePool(100000.0, 7600.0, 10000000.0);
    CHECK(big.ok && big.impactPct > 50.0 && big.out < 7600.0);
    // fee monotonicity: bigger fee → less out
    PoolQuoteResult f0 = quotePool(100000.0, 7600.0, 1000.0, 0);
    PoolQuoteResult f30 = quotePool(100000.0, 7600.0, 1000.0, 30);
    CHECK(f0.out > f30.out);
}

static void test_pool_shares() {
    CHECK_NEAR(sharesForDeposit(1000.0, 76.0, 100.0, 500.0), 50.0, 1e-12);
    CHECK(sharesForDeposit(0, 76, 10, 500) == 0);
    CHECK(sharesForDeposit(1000, 76, 0, 500) == 0);
    CHECK(sharesForDeposit(1000, 76, -5, 500) == 0);
    double a = 0, b = 0;
    withdrawProRata(1000.0, 76.0, 250.0, 1000.0, a, b);
    CHECK_NEAR(a, 250.0, 1e-12);
    CHECK_NEAR(b, 19.0, 1e-12);
    withdrawProRata(1000, 76, 0, 1000, a, b);
    CHECK(a == 0 && b == 0);
    // burn more than total clamps to full reserves
    withdrawProRata(1000, 76, 5000, 1000, a, b);
    CHECK_NEAR(a, 1000, 1e-12);
    CHECK_NEAR(b, 76, 1e-12);
}

/* ---------------- market-making planner ---------------- */

static void test_planQuotes_basic() {
    MakerPolicy pol;
    pol.anchorPx = 0.095;                 // PESA in PUSD
    pol.bidOffsetPct = pol.askOffsetPct = 5;
    pol.bidBudgetCounter = pol.askBudgetCounter = 500;
    pol.minNotional = 1.0;
    PairVerdict live; live.health = BookHealth::HEALTHY; live.bestAsk = 0.0975; live.bestBid = 0.0925;
    QuotePlan p = planQuotes(pol, live, 20000.0, 5000.0, 0.094);
    CHECK(p.placeAsk && p.placeBid);
    CHECK_NEAR(p.askPx, 0.095 * 1.05, 1e-12);
    CHECK_NEAR(p.bidPx, 0.095 * 0.95, 1e-12);
    // raw plan wants 20000 × 0.09975 = 1995 counter > 500 budget → capped
    CHECK(p.askNotional <= 500.0 + 1e-9);
    CHECK(p.bidNotional <= 500.0 + 1e-9);
    CHECK(p.bidPx < p.askPx);
}

static void test_planQuotes_dustVeto() {
    MakerPolicy pol;
    pol.anchorPx = 0.095;
    pol.minNotional = 1.0;
    pol.bidBudgetCounter = pol.askBudgetCounter = 500;
    PairVerdict live; live.health = BookHealth::HEALTHY; live.bestAsk = 0.0975; live.bestBid = 0.0925;
    // 5 PESA of inventory at 0.0998 = 0.499 counter < 1.0 min notional → NO dust offer
    QuotePlan p = planQuotes(pol, live, 5.0, 5000.0, 0.094);
    CHECK(!p.placeAsk);
    CHECK(p.placeBid);
    CHECK(p.note.find("no dust offers") != std::string::npos);
    // zero counter inventory → no bid
    QuotePlan p2 = planQuotes(pol, live, 20000.0, 0.0, 0.094);
    CHECK(!p2.placeBid && p2.placeAsk);
}

static void test_planQuotes_knifeGuard() {
    MakerPolicy pol;
    pol.anchorPx = 0.095;
    pol.knifeGuardPct = 15;
    pol.bidBudgetCounter = pol.askBudgetCounter = 500;
    PairVerdict live; live.health = BookHealth::HEALTHY; live.bestAsk = 0.0975; live.bestBid = 0.0925;
    // window low 0.079 = anchor × 0.832 < anchor × 0.85 → bids stand down
    QuotePlan p = planQuotes(pol, live, 20000.0, 5000.0, 0.079);
    CHECK(!p.placeBid && p.placeAsk);
    CHECK(p.note.find("knife") != std::string::npos);
    // window low inside the band → bids place
    QuotePlan p2 = planQuotes(pol, live, 20000.0, 5000.0, 0.0903);
    CHECK(p2.placeBid);
}

static void test_planQuotes_spreadFloor() {
    MakerPolicy pol;
    pol.anchorPx = 0.095;
    pol.bidOffsetPct = 30;                 // naive bid = 0.0665 — but live ask is 0.07
    pol.spreadFloorPct = 2;
    pol.bidBudgetCounter = pol.askBudgetCounter = 500;
    PairVerdict live; live.health = BookHealth::HEALTHY; live.bestAsk = 0.070; live.bestBid = 0.06;
    QuotePlan p = planQuotes(pol, live, 20000.0, 5000.0, 0.094);
    CHECK(p.placeBid);
    // G6: bid may never be within 2% of the live best ask
    CHECK(p.bidPx <= 0.070 * 0.98 + 1e-12);
}

static void test_planQuotes_crossedRefusal() {
    MakerPolicy pol;
    pol.anchorPx = 0.095;
    pol.bidBudgetCounter = pol.askBudgetCounter = 500;
    PairVerdict crossed; crossed.health = BookHealth::CROSSED; crossed.bestAsk = 0.07; crossed.bestBid = 0.08;
    QuotePlan p = planQuotes(pol, crossed, 20000.0, 5000.0, 0.094);
    CHECK(!p.placeBid && !p.placeAsk);
    // planner must never emit a crossed pair even if inventory math says so
    PairVerdict live; live.health = BookHealth::HEALTHY; live.bestAsk = 0.0; live.bestBid = 0.0;
    pol.askOffsetPct = pol.bidOffsetPct = 0;  // both at anchor
    QuotePlan p2 = planQuotes(pol, live, 20000.0, 5000.0, 0.094);
    CHECK(!p2.placeBid && !p2.placeAsk);     // bid == ask → refuse broadcast
}

static void test_hysteresis() {
    CHECK(!driftBeyondHysteresis(0.095, 0.09501, 0.5));   // inside band → hold
    CHECK(driftBeyondHysteresis(0.095, 0.0956, 0.5));     // beyond → broadcast
    CHECK(driftBeyondHysteresis(0.095, 0.0, 0.5));        // no standing quote → broadcast
}

/* ---------------- end-to-end: the real 2026-12-20 book ---------------- */

static void test_real_book_shape() {
    // PESA/XLM as the audit saw it: ask wall 0.76079×13600.84, one dust bid
    RawSide asks; asks.bidOrientation = false;
    asks.levels = { { 0.76079, 13600.84 } };
    RawSide bids; bids.bidOrientation = true;
    bids.levels = { { 1.3344399, 2.5 } };
    PairVerdict v = auditPair(asks, bids);
    // a 200 PESA market sell would REALIZE ~2.5 XLM then nothing — the verdict
    // must never call this HEALTHY
    CHECK(v.health != BookHealth::HEALTHY);
    // with the second maker's bid funded (G-guarded), the same book heals:
    RawSide asks2; asks2.bidOrientation = false;
    asks2.levels = { { 0.76079, 13600.84 } };
    RawSide bids2; bids2.bidOrientation = false;
    bids2.levels = { { 0.7300, 2000.0 } };  // ≈1505 counter units of bid
    PairVerdict v2 = auditPair(asks2, bids2);
    CHECK(v2.health == BookHealth::HEALTHY);
    CHECK(v2.bidDepthCounter > 1400.0);
}

int main() {
    test_normalizeBids();
    test_sanitizeLevels();
    test_auditPair_healthy();
    test_auditPair_dustTrap_oneBid();
    test_auditPair_noBids();
    test_auditPair_crossed();
    test_auditPair_wideSpread();
    test_electRoute();
    test_quotePool();
    test_pool_shares();
    test_planQuotes_basic();
    test_planQuotes_dustVeto();
    test_planQuotes_knifeGuard();
    test_planQuotes_spreadFloor();
    test_planQuotes_crossedRefusal();
    test_hysteresis();
    test_real_book_shape();
    std::printf("book-policy-test: ALL %d checks passed\n", g_checks);
    return 0;
}
