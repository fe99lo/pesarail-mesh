/**
 * dex-pricing.h — the reference PESA truth-pricing engine (Rectangle mesh).
 *
 * WHY THIS EXISTS (CEO directive, 2026-12-20): "a code problem made the market
 * cap display wrongly onchain" — dust offers priced at 1e-7 XLM/PESA and an
 * INT32_MAX artifact (2147000000) sat at the top of the public book, so every
 * explorer that multiplies supply by best-bid/best-ask/last-trade printed a
 * collapsed market cap, while the real wall cleared around 0.76-0.89 XLM/PESA.
 *
 * THIS MODULE IS THE SPEC: one implementation of the finance-reviewed filters
 * every other leg mirrors (relay.py, live.js). If the C++ disagrees with a
 * mirror, the C++ wins and the mirror is a bug. Everything here is pure and
 * deterministic — no network, no clock reads, fully unit-tested in
 * dex-pricing-tests.cpp.
 *
 * Units contract (matches Horizon's PESA->XLM book):
 *   - prices are XLM per 1 PESA (double).
 *   - ask levels carry PESA amounts; bid levels carry XLM amounts (converters
 *     multiply a bid's PESA amount by its price before feeding the engine).
 *   - trades carry px (XLM/PESA) and proceedsXlm.
 *
 * Zero dependencies. C++17. Build:  make dex-pricing-test && ./dex-pricing-test
 */
#pragma once

#include <vector>
#include <string>
#include <cstdint>

namespace rectangle {

/** One executed DEX trade, already normalized to XLM-per-PESA. */
struct Trade {
    double px;          // XLM per PESA
    double proceedsXlm; // counter volume in XLM
    long long atMs;     // trade time, epoch ms
};

/** One orderbook level. asks hold PESA size, bids hold XLM size. */
struct Level {
    double price;   // XLM per PESA
    double amount;  // asks: PESA offered; bids: XLM offered
};

struct Book {
    std::vector<Level> asks; // ascending price
    std::vector<Level> bids; // descending price
};

/** Confidence ladder — a widget may never overpromise freshness. */
enum class Confidence {
    TRADES_LIVE,   // a clean trade printed within 24h
    TRADES_RECENT, // clean trades within 72h
    TRADES_STALE,  // clean trades older than 72h (indicative only)
    WALL_ONLY,     // no usable trades; sanitized book best-quote carries the price
    UNAVAILABLE    // nothing honest to publish
};

const char* confidenceName(Confidence c);

/** Verdict of the pricing kernel. basis is a human string for UI labels. */
struct PricingResult {
    double priceXlm = 0.0;     // the truth price (0 when UNAVAILABLE)
    double cleanTrades = 0;    // how many trades survived the filters
    double newestAgeHours = -1;// age of the newest clean trade (-1 = none)
    Confidence confidence = Confidence::UNAVAILABLE;
    std::string basis;
};

/** Market-cap truth block. */
struct MarketCap {
    double fdvUsd = 0.0;         // priceUsd x totalSupply
    double marketCapUsd = 0.0;   // same today — PESA is fully minted, no vesting contract
    double totalSupply = 0.0;    // passed in (100M, issuer-locked)
};

/** Slippage for a taker order of `sizePesa` against a sanitized book. */
struct QuoteResult {
    bool ok = false;
    double avgPrice = 0.0;    // achieved XLM per PESA
    double topPrice = 0.0;    // best level before the walk
    double slippagePct = 0.0; // (avg - top) / top, positive = worse
    double filledPesa = 0.0;  // how much of `sizePesa` the book can fill
};

/* ---------------- filters (the finance-reviewed constants) ---------------- */

/** Minimum sane PESA price: below this the print is dust, not a market. */
constexpr double MIN_SANE_PX = 0.01;          // XLM per PESA
/** Minimum notional per trade to count as a real print. */
constexpr double MIN_TRADE_PROCEEDS_XLM = 0.1;
/** Band a trade must sit in around the running median to be clean. */
constexpr double TRADE_BAND_LOW = 0.5;
constexpr double TRADE_BAND_HIGH = 2.0;
/** Minimum notional for an orderbook level to count as depth. */
constexpr double MIN_LEVEL_NOTIONAL_XLM = 0.1;
/** Never trust a book level beyond this multiple of the reference price. */
constexpr double LEVEL_BAND_LOW = 0.5;
constexpr double LEVEL_BAND_HIGH = 2.0;
/** INT32_MAX artifact detector (2147483647-class prices from broken clients). */
constexpr double ARTIFACT_PX = 2100000000.0;

/* ---------------- pricing ---------------- */

double median(std::vector<double> values);

/** The truth price from executed trades. Deterministic: pass 1 takes the
 *  median of proceeds-passing prints as the reference band anchor; pass 2
 *  keeps band-passing prints; pass 3 returns the median of the newest 10. */
PricingResult priceFromTrades(const std::vector<Trade>& trades, long long nowMs);

/** Drop dust/artifact levels. ALWAYS dropped: price < MIN_SANE_PX (dust
 *  class: 1e-7, 4.66e-10...), price >= ARTIFACT_PX (INT32_MAX-class),
 *  zero/nan prices, notional < MIN_LEVEL_NOTIONAL_XLM. When refPx > 0 also
 *  dropped: price outside [0.5x, 2x] ref. */
Book sanitizeBook(const Book& raw, double refPx);

/** Walk the sanitized book for a taker size. side: "ask" = buying PESA with
 *  XLM, "bid" = selling PESA into XLM bids. */
QuoteResult quoteForSize(const Book& clean, const char* side, double sizePesa);

/** Market cap truth from a priced asset. */
MarketCap marketCap(double priceXlm, double xlmUsd, double totalSupply);

} // namespace rectangle
