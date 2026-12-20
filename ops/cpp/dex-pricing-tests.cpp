/**
 * dex-pricing-tests.cpp — unit tests for the truth-pricing kernel.
 *
 * The fixtures are the REAL failure modes seen on mainnet (2026-12):
 *   - dust trades at 1e-7 XLM/PESA that stamped the last price and collapsed
 *     the explorer market cap;
 *   - dust offers (2 + 4.9997 + 1 PESA) resting at 1e-7 on both sides;
 *   - an INT32_MAX artifact ask (2147000000 XLM/PESA) from a broken client;
 *   - a zero-price bid (price 0.0000000, 1 PESA);
 *   - the real wall at 0.7684 with 1,000,000 PESA.
 * Build & run:  make dex-pricing-test && ./dex-pricing-test
 */
#include "dex-pricing.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>

using namespace rectangle;

static int g_fail = 0, g_pass = 0;

#define CHECK_CLOSE(label, got, want, tol) do {                                  \
    if (std::fabs((got) - (want)) <= (tol)) { ++g_pass; }                        \
    else { ++g_fail; std::printf("FAIL %s: got %.10f want %.10f\n",              \
                                 label, (double)(got), (double)(want)); }        \
} while (0)

#define CHECK_TRUE(label, cond) do {                                             \
    if (cond) { ++g_pass; }                                                      \
    else { ++g_fail; std::printf("FAIL %s\n", label); }                          \
} while (0)

static const long long NOW = 1766000000000LL; // fixed "now" for determinism

static void testMedian() {
    CHECK_CLOSE("median odd", median({3, 1, 2}), 2.0, 1e-12);
    CHECK_CLOSE("median even", median({4, 1, 3, 2}), 2.5, 1e-12);
    CHECK_CLOSE("median empty", median({}), 0.0, 1e-12);
}

/** Mainnet 2026-12 tape: real trades ~0.76-0.89 plus the dust prints. */
static std::vector<Trade> mainnetTape() {
    const long long day = 86400000LL;
    return {
        // the good tape (real wall prints)
        {0.7684126, 190.0, NOW - 1 * day},
        {0.7727021, 12.0,  NOW - 1 * day},
        {0.7613948, 2.4,   NOW - 2 * day},
        {0.8002628, 4.2,   NOW - 3 * day},
        {0.8890969, 18.0,  NOW - 4 * day},
        {0.7692308, 0.35,  NOW - 6 * day},
        {0.7593014, 8.0,   NOW - 7 * day},
        // the poison prints (what broke the explorer market cap)
        {0.0000001, 0.00001,   NOW - 1 * day},   // 100 PESA for 0.00001 XLM
        {0.0000001, 0.0002499, NOW - 2 * day},   // 2500 PESA for 0.00025 XLM
        {0.0000001, 0.0000001, NOW - 2 * day},   // 1 PESA dust print
        {2.5,       0.001,     NOW - 2 * day},   // tiny notional, sane px — dropped
        {0.38,      5.0,       NOW - 9 * day},   // band outlier vs ref — dropped
    };
}

static void testPriceFromTradesMainnet() {
    const auto r = priceFromTrades(mainnetTape(), NOW);
    CHECK_TRUE("confidence ladder = TRADES_LIVE", r.confidence == Confidence::TRADES_LIVE);
    CHECK_TRUE("clean count is the 7 good prints", r.cleanTrades == 7);
    // median of the newest 10 clean = median of all 7 (sorted px):
    // 0.7593014 0.7613948 0.7684126 0.7692308 0.7727021 0.8002628 0.8890969 -> 0.7692308
    CHECK_CLOSE("truth price is the tape median", r.priceXlm, 0.7692308, 1e-7);
    CHECK_TRUE("freshness age sane", r.newestAgeHours >= 24.0 && r.newestAgeHours < 48.0);
}

static void testDustOnlyTapeIsUnavailable() {
    const std::vector<Trade> dust = {
        {0.0000001, 0.00001, NOW - 3600000LL},
        {0.0000001, 0.00002, NOW - 7200000LL},
    };
    const auto r = priceFromTrades(dust, NOW);
    CHECK_TRUE("dust-only tape is UNAVAILABLE", r.confidence == Confidence::UNAVAILABLE);
    CHECK_TRUE("dust-only price is 0", r.priceXlm == 0.0);
}

static void testStaleTapeLadder() {
    const auto good = mainnetTape();
    std::vector<Trade> aged;
    for (const auto& t : good) aged.push_back({t.px, t.proceedsXlm, NOW - 200LL * 86400000LL});
    const auto r = priceFromTrades(aged, NOW);
    CHECK_TRUE("old clean tape is TRADES_STALE", r.confidence == Confidence::TRADES_STALE);
    CHECK_CLOSE("stale tape still prices the median", r.priceXlm, 0.7692308, 1e-7);
}

/** The book Horizon serves on 2026-12-20, canonical XLM-per-PESA units:
 *  real asks (13,620.7688349 + 2,496.7165330 @ 0.76079, the 1M wall @
 *  0.7684126, 1k @ 0.954) against dust bids (1e-7 x2, the INT32_MAX-mirror
 *  artifact 4.657e-10, a zero price) — the exact poison that collapsed the
 *  explorer market cap display. */
static Book poisonedBook() {
    Book b;
    // asks: PESA sellers (amount = PESA)
    b.asks = {
        {0.7607900,    13620.7688349},
        {0.7607901,    2496.7165330},
        {0.7684126,    1000000.0},   // the real 1M wall
        {0.9540,       1000.0},
        {0.0000000466, 1.0},         // dust ask class (dropped: price + notional)
        {2147000000.0, 1.0},         // INT32_MAX artifact (dropped by class)
    };
    // bids: XLM buyers (amount = XLM)
    b.bids = {
        {0.0000001,  2.0},           // dust bid, always dropped (price floor)
        {0.0000001,  4.9997501},     // dust bid
        {0.0,        1.0},           // zero-price malformed bid
        {0.7565,     120.0},         // real bid: 120 XLM at 0.7565
    };
    return b;
}

static void testSanitizeBook() {
    const Book clean = sanitizeBook(poisonedBook(), 0.7692308);
    CHECK_TRUE("real asks kept, dust+artifact dropped", clean.asks.size() == 4);
    CHECK_TRUE("real bid kept, dust bids dropped", clean.bids.size() == 1);
    CHECK_CLOSE("best ask is the 0.76079 level", clean.asks[0].price, 0.7607900, 1e-9);
    CHECK_CLOSE("best bid is the real bid", clean.bids[0].price, 0.7565, 1e-9);
    // no-reference path still drops dust by the absolute floor and artifacts
    const Book c2 = sanitizeBook(poisonedBook(), 0.0);
    CHECK_TRUE("no-ref path keeps sane levels only", c2.asks.size() == 4 && c2.bids.size() == 1);
}

static void testQuoteForSize() {
    const Book clean = sanitizeBook(poisonedBook(), 0.7692308);
    // buying 10k PESA: fully inside the 13.6k level at 0.76079 -> no slippage
    const auto q1 = quoteForSize(clean, "ask", 10000);
    CHECK_TRUE("small ask fills", q1.ok);
    CHECK_CLOSE("small ask avg = top", q1.avgPrice, 0.7607900, 1e-9);
    CHECK_CLOSE("small ask slippage 0", q1.slippagePct, 0.0, 1e-12);
    // buying 600k PESA: 16,117.4853679 @ 0.76079 levels + 583,882.5146321 @ the 1M wall
    const auto q2 = quoteForSize(clean, "ask", 600000);
    CHECK_TRUE("large ask fills", q2.ok);
    CHECK_CLOSE("large ask fill amount", q2.filledPesa, 600000.0, 1e-6);
    CHECK_TRUE("large ask slips positive", q2.slippagePct > 0.0);
    const double expectAvg =
        (13620.7688349 * 0.7607900 + 2496.7165330 * 0.7607901 + 583882.5146321 * 0.7684126) / 600000.0;
    CHECK_CLOSE("large ask avg price math", q2.avgPrice, expectAvg, 1e-9);
    // selling 100 PESA into the 120 XLM bid -> fills fully at the bid price
    const auto q3 = quoteForSize(clean, "bid", 100);
    CHECK_TRUE("bid-side fill ok", q3.ok);
    CHECK_CLOSE("bid-side avg = bid price", q3.avgPrice, 0.7565, 1e-9);
    // oversized sell: bid capacity = 120/0.7565 ≈ 158.6 PESA only
    const auto q4 = quoteForSize(clean, "bid", 500000);
    CHECK_TRUE("oversized sell partial", q4.ok);
    CHECK_TRUE("oversized sell filled < size", q4.filledPesa < 500000.0);
    CHECK_TRUE("partial fill is the bid capacity", std::fabs(q4.filledPesa - 120.0 / 0.7565) < 1e-4);
    // buying against an empty book never fabricates a price
    const Book empty = sanitizeBook(Book{}, 0.0);
    const auto q5 = quoteForSize(empty, "ask", 100);
    CHECK_TRUE("empty book quote refused", !q5.ok);
}

static void testMarketCap() {
    const auto m = marketCap(0.7692308, 0.118251, 100000000.0);
    // 0.7692308 * 0.118251 = 0.090962434... USD
    CHECK_CLOSE("market cap = price x supply", m.marketCapUsd, 9096243.4 * 0.0 + 0.7692308 * 0.118251 * 100000000.0, 1e-3);
    CHECK_CLOSE("fdv equals market cap (fully minted)", m.fdvUsd, m.marketCapUsd, 1e-9);
    const auto bad = marketCap(0.0, 0.118251, 100000000.0);
    CHECK_TRUE("unpriced cap refuses to fabricate", bad.marketCapUsd == 0.0);
}

/** End-to-end: the poisoned mainnet state must still yield the truth. */
static void testEndToEndMainnetTruth() {
    const auto px = priceFromTrades(mainnetTape(), NOW);
    const Book clean = sanitizeBook(poisonedBook(), px.priceXlm);
    const auto q = quoteForSize(clean, "ask", 1000);
    const auto m = marketCap(px.priceXlm, 0.118251, 100000000.0);
    CHECK_TRUE("E2E quote stands on the real ask", q.ok && q.avgPrice > 0.7);
    CHECK_TRUE("E2E market cap is ~$9.1M, not dust", m.marketCapUsd > 8000000.0);
    // the pre-fix world for contrast: naive best-bid/last-print would read 1e-7
    const double naiveCap = 0.0000001 * 0.118251 * 100000000.0;
    CHECK_TRUE("naive cap was the broken display", naiveCap < 5.0);
}

int main() {
    testMedian();
    testPriceFromTradesMainnet();
    testDustOnlyTapeIsUnavailable();
    testStaleTapeLadder();
    testSanitizeBook();
    testQuoteForSize();
    testMarketCap();
    testEndToEndMainnetTruth();
    std::printf("dex-pricing-tests: %d passed, %d failed\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}
