/**
 * dex-pricing.cpp — reference implementation of the Rectangle truth-pricing
 * kernel. See dex-pricing.h for the units contract and rationale.
 */
#include "dex-pricing.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <numeric>

namespace rectangle {

const char* confidenceName(Confidence c) {
    switch (c) {
        case Confidence::TRADES_LIVE:   return "TRADES_LIVE";
        case Confidence::TRADES_RECENT: return "TRADES_RECENT";
        case Confidence::TRADES_STALE:  return "TRADES_STALE";
        case Confidence::WALL_ONLY:     return "WALL_ONLY";
        case Confidence::UNAVAILABLE:   return "UNAVAILABLE";
    }
    return "UNAVAILABLE";
}

double median(std::vector<double> values) {
    if (values.empty()) return 0.0;
    std::sort(values.begin(), values.end());
    const size_t n = values.size();
    if (n % 2 == 1) return values[n / 2];
    return 0.5 * (values[n / 2 - 1] + values[n / 2]);
}

PricingResult priceFromTrades(const std::vector<Trade>& trades, long long nowMs) {
    PricingResult out;
    // pass 1: size-passing prints anchor the reference band
    std::vector<double> sized;
    sized.reserve(trades.size());
    for (const auto& t : trades) {
        if (!(t.px > 0) || !std::isfinite(t.px)) continue;
        if (t.px >= ARTIFACT_PX) continue;                 // INT32_MAX-class artifact
        if (!(t.proceedsXlm >= MIN_TRADE_PROCEEDS_XLM)) continue;
        sized.push_back(t.px);
    }
    const double ref = median(sized);
    // pass 2: price-sane, band-clean prints
    std::vector<const Trade*> clean;
    for (const auto& t : trades) {
        if (!(t.px >= MIN_SANE_PX) || !std::isfinite(t.px)) continue;
        if (t.px >= ARTIFACT_PX) continue;
        if (!(t.proceedsXlm >= MIN_TRADE_PROCEEDS_XLM)) continue;
        if (ref > 0 && !(t.px >= ref * TRADE_BAND_LOW && t.px <= ref * TRADE_BAND_HIGH)) continue;
        clean.push_back(&t);
    }
    if (clean.empty()) return out; // UNAVAILABLE
    // newest first for the freshness ladder
    std::sort(clean.begin(), clean.end(),
              [](const Trade* a, const Trade* b) { return a->atMs > b->atMs; });
    std::vector<double> top;
    top.reserve(10);
    for (size_t i = 0; i < clean.size() && i < 10; ++i) top.push_back(clean[i]->px);
    out.priceXlm = median(top);
    out.cleanTrades = static_cast<double>(clean.size());
    out.newestAgeHours = nowMs > clean.front()->atMs
        ? static_cast<double>(nowMs - clean.front()->atMs) / 3600000.0
        : 0.0;
    if (out.newestAgeHours <= 24.0) {
        out.confidence = Confidence::TRADES_LIVE;
        out.basis = "median of last 10 executed DEX trades (dust-filtered)";
    } else if (out.newestAgeHours <= 72.0) {
        out.confidence = Confidence::TRADES_RECENT;
        out.basis = "median of executed DEX trades (aging)";
    } else {
        out.confidence = Confidence::TRADES_STALE;
        out.basis = "median of executed DEX trades (indicative — no fresh print)";
    }
    return out;
}

Book sanitizeBook(const Book& raw, double refPx) {
    const double lo = refPx > 0 ? refPx * LEVEL_BAND_LOW : 0.0;
    const double hi = refPx > 0 ? refPx * LEVEL_BAND_HIGH : 0.0;
    Book out;
    out.asks.reserve(raw.asks.size());
    out.bids.reserve(raw.bids.size());
    for (const auto& l : raw.asks) {
        if (!std::isfinite(l.price) || !(l.price > 0)) continue;      // zero/nan price
        if (!(l.price >= MIN_SANE_PX)) continue;                      // dust class, always
        if (l.price >= ARTIFACT_PX) continue;                        // INT32_MAX artifact
        if (!(l.amount > 0)) continue;
        if (l.amount * l.price < MIN_LEVEL_NOTIONAL_XLM) continue;   // dust notional
        if (refPx > 0 && !(l.price >= lo && l.price <= hi)) continue; // insane level
        out.asks.push_back(l);
    }
    for (const auto& l : raw.bids) {
        if (!std::isfinite(l.price) || !(l.price > 0)) continue;
        if (!(l.price >= MIN_SANE_PX)) continue;                      // dust class, always
        if (l.price >= ARTIFACT_PX) continue;
        if (!(l.amount > 0)) continue;
        if (l.amount < MIN_LEVEL_NOTIONAL_XLM) continue;             // bid amount IS XLM
        if (refPx > 0 && !(l.price >= lo && l.price <= hi)) continue;
        out.bids.push_back(l);
    }
    std::sort(out.asks.begin(), out.asks.end(),
              [](const Level& a, const Level& b) { return a.price < b.price; });
    std::sort(out.bids.begin(), out.bids.end(),
              [](const Level& a, const Level& b) { return a.price > b.price; });
    return out;
}

QuoteResult quoteForSize(const Book& clean, const char* side, double sizePesa) {
    QuoteResult q;
    if (!(sizePesa > 0)) return q;
    const bool isAsk = std::strcmp(side, "ask") == 0;
    const std::vector<Level>& levels = isAsk ? clean.asks : clean.bids;
    if (levels.empty()) return q;
    q.topPrice = levels.front().price;
    double remaining = sizePesa, xlmSpent = 0.0, filled = 0.0;
    for (const auto& l : levels) {
        const double availPesa = isAsk ? l.amount : l.amount / l.price; // bid XLM -> PESA capacity
        const double take = std::min(remaining, availPesa);
        xlmSpent += take * l.price;
        filled += take;
        remaining -= take;
        if (remaining <= 1e-12) break;
    }
    if (filled <= 0) return q;
    q.ok = true;
    q.filledPesa = filled;
    q.avgPrice = xlmSpent / filled;
    q.slippagePct = q.topPrice > 0 ? (q.avgPrice - q.topPrice) / q.topPrice : 0.0;
    // selling into bids: a lower achieved price is WORSE; normalize the sign
    // so slippagePct is always >= 0 when the fill is worse than the top.
    if (!isAsk && q.slippagePct < 0) q.slippagePct = -q.slippagePct;
    return q;
}

MarketCap marketCap(double priceXlm, double xlmUsd, double totalSupply) {
    MarketCap m;
    m.totalSupply = totalSupply;
    if (priceXlm > 0 && xlmUsd > 0 && totalSupply > 0) {
        const double priceUsd = priceXlm * xlmUsd;
        m.marketCapUsd = priceUsd * totalSupply;
        m.fdvUsd = m.marketCapUsd; // PESA: 100M minted at genesis, issuer locked
    }
    return m;
}

} // namespace rectangle
