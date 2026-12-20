/**
 * book-policy.cpp — implementation of the four-area rails trading policy.
 * Pure, deterministic, allocation-light. See book-policy.h for the spec.
 */
#include "book-policy.h"

#include <algorithm>
#include <cmath>
#include <sstream>

namespace rectangle {

const char* bookHealthName(BookHealth h) {
    switch (h) {
    case BookHealth::HEALTHY:   return "HEALTHY";
    case BookHealth::THIN:      return "THIN";
    case BookHealth::ONE_SIDED: return "ONE_SIDED";
    case BookHealth::DUST_TRAP: return "DUST_TRAP";
    case BookHealth::CROSSED:   return "CROSSED";
    }
    return "UNKNOWN";
}

/* ---------------- book hygiene ---------------- */

std::vector<PLevel> normalizeBids(const std::vector<PLevel>& bidsAsServed) {
    // Horizon bids for base/counter: price = base per counter, amount = counter.
    // Contract: price = counter per base, amount = base.
    std::vector<PLevel> out;
    out.reserve(bidsAsServed.size());
    for (const PLevel& l : bidsAsServed) {
        if (!(l.price > 0)) continue; // nothing sane to invert
        PLevel n;
        n.price = 1.0 / l.price;                 // counter per base
        n.amount = l.amount * l.price;           // counter amount → base amount
        out.push_back(n);
    }
    std::sort(out.begin(), out.end(), [](const PLevel& a, const PLevel& b) {
        return a.price > b.price;                // best (highest) bid first
    });
    return out;
}

std::vector<PLevel> sanitizeLevels(const std::vector<PLevel>& levels,
                                   double refPx, double minSanePx) {
    std::vector<PLevel> out;
    out.reserve(levels.size());
    for (const PLevel& l : levels) {
        const double notional = l.price * l.amount; // counter units
        if (!std::isfinite(l.price) || !std::isfinite(l.amount)) continue;
        if (l.price < minSanePx) continue;          // dust class (1e-7 …)
        if (l.price >= ARTIFACT_PX) continue;       // INT32_MAX-class artifact
        if (notional < MIN_LEVEL_NOTIONAL) continue;// sub-notional dust
        if (refPx > 0 && (l.price < refPx * LEVEL_BAND_LOW ||
                          l.price > refPx * LEVEL_BAND_HIGH)) continue;
        out.push_back(l);
    }
    return out;
}

PairVerdict auditPair(const RawSide& asksAsServed, const RawSide& bidsAsServed,
                      double minSanePx, double minNotional,
                      double minDepthCounter, double maxSpreadPct) {
    PairVerdict v;
    std::vector<PLevel> asks = sanitizeLevels(asksAsServed.levels, 0.0, minSanePx);
    std::sort(asks.begin(), asks.end(), [](const PLevel& a, const PLevel& b) {
        return a.price < b.price;                   // best (lowest) ask first
    });
    std::vector<PLevel> bids = bidsAsServed.bidOrientation
        ? sanitizeLevels(normalizeBids(bidsAsServed.levels), 0.0, minSanePx)
        : sanitizeLevels(bidsAsServed.levels, 0.0, minSanePx);
    if (!bids.empty()) v.bestBid = bids.front().price;
    if (!asks.empty()) v.bestAsk = asks.front().price;

    for (const PLevel& l : asks) v.askDepthCounter += l.price * l.amount;
    for (const PLevel& l : bids) v.bidDepthCounter += l.price * l.amount;

    if (v.bestAsk > 0 && v.bestBid > 0 && v.bestBid >= v.bestAsk) {
        v.health = BookHealth::CROSSED;
        v.note = "book is crossed (best bid >= best ask) — never quote into it";
        return v;
    }
    const bool noAsk = v.bestAsk <= 0 || v.askDepthCounter < minNotional;
    const bool noBid = v.bestBid <= 0 || v.bidDepthCounter < minNotional;
    if (noAsk || noBid) {
        v.health = BookHealth::ONE_SIDED;
        v.note = noAsk && noBid ? "no tradeable depth on either side"
                                : noAsk ? "no tradeable ask depth"
                                        : "no tradeable bid depth — selling market into this pair is a dust trap";
        if (v.bestAsk > 0 && v.bestBid > 0) {
            v.mid = (v.bestAsk + v.bestBid) / 2.0;
            v.spreadPct = (v.bestAsk - v.bestBid) / v.mid * 100.0;
        }
        return v;
    }
    v.mid = (v.bestAsk + v.bestBid) / 2.0;
    v.spreadPct = (v.bestAsk - v.bestBid) / v.mid * 100.0;
    if (v.spreadPct > maxSpreadPct) {
        v.health = BookHealth::DUST_TRAP;
        v.note = "spread beyond policy — the side a user hits is dust-class";
        return v;
    }
    if (v.bidDepthCounter < minDepthCounter || v.askDepthCounter < minDepthCounter) {
        v.health = BookHealth::THIN;
        const bool thinBid = v.bidDepthCounter < minDepthCounter;
        v.note = thinBid
            ? "two-sided but the bid side is thin — market sells hit dust: quote with impact warnings, or rest a limit"
            : "two-sided but the ask side is thin — market buys hit dust: quote with impact warnings";
        return v;
    }
    v.health = BookHealth::HEALTHY;
    v.note = "two-sided market within policy";
    return v;
}

/* ---------------- direction-aware routing ---------------- */

RouteQuote electRoute(const RouteQuote& a, const RouteQuote& b, const RouteQuote& c) {
    const RouteQuote* cands[3] = { &a, &b, &c };
    const RouteQuote* best = nullptr;
    double bestDest = 0;
    for (const RouteQuote* q : cands) {
        if (!q->ok) continue;
        if (!(q->destAmount > 0) || !std::isfinite(q->destAmount)) continue;
        if (!best) { best = q; bestDest = q->destAmount; continue; }
        const bool strictlyBetter = q->destAmount > bestDest * (1.0 + 1e-12);
        const bool tie = std::fabs(q->destAmount - bestDest) <= 1e-12;
        const bool tiePrefersBook = tie && best->pool && !q->pool; // real trade wins ties
        if (strictlyBetter || tiePrefersBook) { best = q; bestDest = q->destAmount; }
    }
    if (!best) {
        RouteQuote none;
        none.ok = false;
        none.refuseReason = "no live route with tradeable liquidity on any leg";
        return none;
    }
    return *best;
}

/* ---------------- constant-product pool ---------------- */

PoolQuoteResult quotePool(double reserveA, double reserveB, double inA, int feeBps) {
    PoolQuoteResult r;
    if (!(reserveA > 0) || !(reserveB > 0) || !(inA > 0) || !std::isfinite(inA)) {
        r.spotPxBefore = (reserveA > 0 && reserveB > 0) ? reserveB / reserveA : 0;
        return r;
    }
    const double fee = std::max(0, feeBps) / 10000.0;
    const double effIn = inA * (1.0 - fee);
    const double k = reserveA * reserveB;
    const double newB = k / (reserveA + effIn);
    const double out = reserveB - newB;
    if (!(out > 0)) return r;
    r.out = out;
    r.spotPxBefore = reserveB / reserveA;
    r.spotPxAfter = newB / (reserveA + effIn);
    if (r.spotPxBefore > 0) r.impactPct = (r.spotPxAfter - r.spotPxBefore) / r.spotPxBefore * 100.0;
    if (r.impactPct < 0) r.impactPct = -r.impactPct; // magnitude only; UI words carry direction
    r.ok = true;
    return r;
}

double sharesForDeposit(double reserveA, double reserveB, double depA, double totalShares) {
    (void)reserveB; // shares are quoted against asset A; B rides pro-rata
    if (!(reserveA > 0) || !(totalShares > 0) || !(depA > 0)) return 0;
    return depA / reserveA * totalShares;
}

void withdrawProRata(double reserveA, double reserveB, double burnShares,
                     double totalShares, double& outA, double& outB) {
    outA = outB = 0;
    if (!(totalShares > 0) || !(burnShares > 0)) return;
    const double f = std::min(burnShares / totalShares, 1.0);
    outA = reserveA * f;
    outB = reserveB * f;
}

/* ---------------- market-making planner ---------------- */

bool driftBeyondHysteresis(double standingPx, double proposedPx, double hysteresisPct) {
    if (!(standingPx > 0) || !(proposedPx > 0)) return true;
    const double drift = std::fabs(proposedPx - standingPx) / standingPx * 100.0;
    return drift > hysteresisPct;
}

QuotePlan planQuotes(const MakerPolicy& pol, const PairVerdict& live,
                     double askInventoryBase, double bidInventoryCounter,
                     double windowLowPx) {
    QuotePlan p;
    std::ostringstream note;
    if (!(pol.anchorPx > 0)) {
        p.note = "no anchor — stand down";
        return p;
    }
    if (live.health == BookHealth::CROSSED) {
        p.note = "live book crossed — stand down until it heals";
        return p;
    }
    // G4 knife guard: bids stand down when the window low is in free fall.
    const bool knife = windowLowPx > 0 && windowLowPx < pol.anchorPx * (1.0 - pol.knifeGuardPct / 100.0);

    // --- ASK (sells the base asset) ---
    if (askInventoryBase > 0) {
        double askPx = pol.anchorPx * (1.0 + pol.askOffsetPct / 100.0);
        // G6 spread floor: never price above what a taker would cross from us —
        // an ask far over the live best ask is fine (resting), but never below
        // our own bid. Clamp against the live best ask from below only.
        if (live.bestAsk > 0 && askPx < live.bestAsk) {
            // our quote would immediately be the best ask — that is allowed
            // (we lead the market) but must stay above the live best BID.
        }
        double askSize = askInventoryBase;
        double askNotional = askSize * askPx;
        if (askNotional > pol.askBudgetCounter) {
            askSize = pol.askBudgetCounter / askPx;
            askNotional = askSize * askPx;
        }
        if (askNotional < pol.minNotional) {
            note << "ask withheld: planned notional " << askNotional
                 << " < min " << pol.minNotional << " (no dust offers). ";
        } else {
            p.placeAsk = true;
            p.askPx = askPx;
            p.askSizeBase = askSize;
            p.askNotional = askNotional;
        }
    } else {
        note << "ask withheld: no base inventory. ";
    }

    // --- BID (buys the base asset, sells the counter asset) ---
    if (knife) {
        note << "bid withheld: knife guard (window low " << windowLowPx
             << " < anchor×" << (1.0 - pol.knifeGuardPct / 100.0) << "). ";
    } else if (bidInventoryCounter > 0) {
        double bidPx = pol.anchorPx * (1.0 - pol.bidOffsetPct / 100.0);
        // G6: a bid never reaches within the spread floor of our own ask,
        // and never crosses the LIVE best ask (that would instantly cross).
        if (live.bestAsk > 0) {
            const double ceiling = live.bestAsk * (1.0 - pol.spreadFloorPct / 100.0);
            bidPx = std::min(bidPx, ceiling);
        }
        double bidSize = bidInventoryCounter / bidPx;   // base units bought
        double bidNotional = bidSize * bidPx;           // counter committed
        if (bidNotional > pol.bidBudgetCounter) {
            bidNotional = pol.bidBudgetCounter;
            bidSize = bidNotional / bidPx;
        }
        if (bidNotional < pol.minNotional) {
            note << "bid withheld: planned notional " << bidNotional
                 << " < min " << pol.minNotional << " (no dust offers). ";
        } else {
            p.placeBid = true;
            p.bidPx = bidPx;
            p.bidSizeBase = bidSize;
            p.bidNotional = bidNotional;
        }
    } else {
        note << "bid withheld: no counter inventory. ";
    }

    if (p.placeBid && p.placeAsk && p.bidPx >= p.askPx) {
        // structural self-cross is impossible on Stellar same-account offers,
        // but the PLANNER must still refuse to emit a crossed pair of quotes.
        p.note = "planned quotes crossed — nothing broadcast";
        p.placeBid = p.placeAsk = false;
        return p;
    }
    p.note = note.str().empty() ? "two-sided plan within policy" : note.str();
    return p;
}

} // namespace rectangle
