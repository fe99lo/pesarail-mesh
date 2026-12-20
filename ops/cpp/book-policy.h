/**
 * book-policy.h — the four-area rails trading policy kernel (Rectangle mesh).
 *
 * WHY THIS EXISTS (CEO mandate, 2026-12-21): the trading design, the swap
 * features and the buy/sell lanes were letting users hit dust traps and see
 * deceiving figures. The fix is four areas built on one shared spec:
 *
 *   1. DIRECTION-AWARE SMART SWAP ROUTING — electRoute(): pick the best of
 *      strict-send, strict-receive and pool quotes by REALIZED destination
 *      value after dust filters, never by a headline rate.
 *   2. UX GUARDRAILS — auditPair() classifies every pair (HEALTHY / THIN /
 *      ONE_SIDED / DUST_TRAP / CROSSED) and quoteForPoolSize walks the
 *      sanitized book so the UI shows price impact and realizable value —
 *      figures that cannot deceive.
 *   3. LIQUIDITY POOLS — quotePool(): the constant-product curve for the
 *      five rails pools (PESA/XLM, PUSD/PESA, PUSD/USDC, PESA/USDC,
 *      USDT0/PESA) so swaps always have formula-priced depth on both sides.
 *   4. MARKET MAKING — planQuotes(): the resting bid/ask planner that keeps
 *      the shared Stellar DEX book healthy and NEVER rests a dust offer.
 *
 * THIS MODULE IS THE SPEC: one implementation of the finance-reviewed rules
 * every other leg mirrors (relay.py, live.js, the browser modules). If a
 * mirror disagrees with the C++, the C++ wins and the mirror is a bug.
 * Everything is pure and deterministic — no network, no clock reads, fully
 * unit-tested in book-policy-tests.cpp.
 *
 * Units contract (one pair = base asset quoted against counter asset):
 *   - every price is COUNTER per 1 BASE (e.g. XLM per PESA).
 *   - ask levels: { price: counter-per-base, amount: base units }.
 *   - bid levels arrive from Horizon as { price: base-per-counter,
 *     amount: counter units } — normalizeLevels() inverts them.
 *   - "notional" always means COUNTER units (value), never raw size.
 *
 * Zero dependencies. C++17. Build + test:
 *   g++ -O2 -std=c++17 -Wall -Wextra -o book-policy-test \
 *     ops/cpp/book-policy.cpp ops/cpp/book-policy-tests.cpp ops/cpp/dex-pricing.cpp
 *   ./book-policy-test
 */
#pragma once

#include <string>
#include <vector>

namespace rectangle {

/** One orderbook level, normalized: price is counter-per-base. */
struct PLevel {
    double price;    // counter per 1 base
    double amount;   // BASE units at this price
};

/** Raw book the way Horizon serves it for one orientation. */
struct RawSide {
    std::vector<PLevel> levels;  // as served
    bool bidOrientation = false; // true when prices are base-per-counter (bids)
};

/* ---------------- policy constants (finance-reviewed) ---------------- */

/** Minimum sane price in counter-per-base: below this the level is dust. */
constexpr double MIN_SANE_PX = 0.01;
/** Minimum notional (counter units) for a level or an offer to count. */
constexpr double MIN_LEVEL_NOTIONAL = 0.1;
/** Never rest a market-making offer smaller than this counter notional. */
constexpr double MIN_MM_NOTIONAL = 1.0;
/** Artifact detector (INT32_MAX-class prices from broken clients). */
constexpr double ARTIFACT_PX = 2100000000.0;
/** Level band around the reference price. */
constexpr double LEVEL_BAND_LOW = 0.5;
constexpr double LEVEL_BAND_HIGH = 2.0;
/** Constant-product pool fee in basis points (Stellar protocol 20). */
constexpr int POOL_FEE_BPS = 30;
/** The five rails pools, canonical order (native < alphanum4 < alphanum12,
 *  then code asc, then issuer asc). Names only — the id is derived from the
 *  assets themselves, see docs/TRADING-POLICY.md. */
inline const char* const RAILS_POOLS[5] = {
    "XLM/PESA", "PESA/PUSD", "USDC/PUSD", "PESA/USDC", "PESA/USDT0",
};

/* ---------------- book hygiene (area 2 + 4) ---------------- */

enum class BookHealth {
    HEALTHY,    // two-sided, both sides tradeable, sane spread
    THIN,       // two-sided but one side carries little depth
    ONE_SIDED,  // a side has no tradeable level at all
    DUST_TRAP,  // the tradeable side a user would hit is dust-class
    CROSSED,    // best bid >= best ask — broken book, never quote into it
};

const char* bookHealthName(BookHealth h);

struct PairVerdict {
    double mid = 0;               // (bestAsk + bestBid) / 2, counter-per-base
    double bestAsk = 0;           // 0 = no tradeable ask level
    double bestBid = 0;           // 0 = no tradeable bid level
    double spreadPct = 0;         // (ask - bid) / mid × 100
    double askDepthCounter = 0;   // notional on the ask side, policy-clean
    double bidDepthCounter = 0;   // notional on the bid side, policy-clean
    BookHealth health = BookHealth::ONE_SIDED;
    std::string note;             // one honest sentence for the UI
};

/** Invert Horizon bid levels (base-per-counter, counter amounts) into the
 *  normalized contract (counter-per-base, base amounts). */
std::vector<PLevel> normalizeBids(const std::vector<PLevel>& bidsAsServed);

/** Drop dust / artifact / band-violating / sub-notional levels. */
std::vector<PLevel> sanitizeLevels(const std::vector<PLevel>& levels,
                                   double refPx, double minSanePx);

/** The two-sided verdict for one pair from raw sides as Horizon serves them. */
PairVerdict auditPair(const RawSide& asksAsServed, const RawSide& bidsAsServed,
                      double minSanePx = MIN_SANE_PX,
                      double minNotional = MIN_LEVEL_NOTIONAL,
                      double minDepthCounter = 5.0,
                      double maxSpreadPct = 10.0);

/* ---------------- direction-aware routing (area 1) ---------------- */

struct RouteQuote {
    bool ok = false;            // false = unusable (no liquidity / dust trap)
    double destAmount = 0;      // REALIZED destination units
    double worstCaseDest = 0;   // after the slippage floor
    double impactPct = 0;       // realized vs top-of-book reference, >= 0
    bool pool = false;          // pool hop (formula price) vs book (real trade)
    std::string op;             // "strict_send" | "strict_receive" | "pool"
    std::string pathNote;       // human route, e.g. "PESA → XLM → USDC"
    std::string refuseReason;   // when ok=false, the honest refusal
};

/** Elect the best route: max REALIZED destAmount among ok quotes; ties go
 *  to the book (a real trade) over the pool; a quote whose destAmount is
 *  dust-class against the best valid quote is refused, never averaged. */
RouteQuote electRoute(const RouteQuote& a, const RouteQuote& b, const RouteQuote& c);

/* ---------------- constant-product pool (area 3) ---------------- */

struct PoolQuoteResult {
    bool ok = false;
    double out = 0;             // destination units out
    double impactPct = 0;       // vs the pool's own spot before the trade
    double spotPxBefore = 0;    // reserveB / reserveA (counter-per-base sense)
    double spotPxAfter = 0;
};

/** The pool curve: put `inA` of reserveA in, get reserveB units out.
 *  Effective input is fee-adjusted (feeBps), output follows x·y = k. */
PoolQuoteResult quotePool(double reserveA, double reserveB, double inA,
                          int feeBps = POOL_FEE_BPS);

/** Liquidity-provider shares for a deposit proportional to reserves. */
double sharesForDeposit(double reserveA, double reserveB, double depA,
                        double totalShares);

/** Withdraw: pro-rata assets out for burned shares. */
void withdrawProRata(double reserveA, double reserveB, double burnShares,
                     double totalShares, double& outA, double& outB);

/* ---------------- market-making planner (area 4) ---------------- */

struct MakerPolicy {
    double anchorPx = 0;            // reference price, counter-per-base
    double bidOffsetPct = 5;        // bid rests anchor × (1 − offset)
    double askOffsetPct = 5;        // ask rests anchor × (1 + offset)
    double bidBudgetCounter = 500;  // max counter value committed on ONE bid
    double askBudgetCounter = 500;  // max counter value committed on ONE ask
    double minNotional = MIN_MM_NOTIONAL;  // THE dust rule
    double spreadFloorPct = 2;      // G6: never cross our own opposite side
    double hysteresisPct = 0.5;     // G10: only rebroadcast beyond this drift
    double knifeGuardPct = 15;      // G4: stand bids down below anchor × (1 − knife)
};

struct QuotePlan {
    bool placeBid = false;
    bool placeAsk = false;
    double bidPx = 0;               // counter-per-base
    double bidSizeBase = 0;         // base units
    double bidNotional = 0;         // counter units (size × price)
    double askPx = 0;
    double askSizeBase = 0;
    double askNotional = 0;
    std::string note;
};

/** The resting quote planner. Inputs: the policy, the live two-sided
 *  verdict, free inventory on each side (base units for the bid inventory
 *  counter side... see units contract: bid sells counter, ask sells base)
 *  and the lowest clean trade/level price inside the knife window. */
QuotePlan planQuotes(const MakerPolicy& pol, const PairVerdict& live,
                     double askInventoryBase, double bidInventoryCounter,
                     double windowLowPx);

/** Hysteresis gate: a quote change beyond `hysteresisPct` of the standing
 *  quote is worth broadcasting; inside it, hold (no offer churn). */
bool driftBeyondHysteresis(double standingPx, double proposedPx, double hysteresisPct);

} // namespace rectangle
