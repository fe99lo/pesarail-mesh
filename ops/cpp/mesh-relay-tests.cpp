// mesh-relay-tests.cpp — the specialized-tester suite for the relay node core.
//
// Run: ./mesh-relay-tests   (exit 0 = all green)
// Wired into mesh-relay.yml; every push re-proves: JSON parsing, strkey
// validation, command parsing, the finance-reviewed PESA price oracle
// (dust resistance, median, staleness ladder, bid inversion), the registry
// round-trip and the JSON escaping of emoji payloads.

#include <cassert>
#include <cstdio>
#include <string>
#include <vector>

#include "mesh-relay-lib.h"

using namespace meshrelay;

static int g_pass = 0, g_fail = 0;
#define CHECK(cond) do { if (cond) { g_pass++; } else { g_fail++; std::printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond); } } while (0)

static void testJsonHelpers() {
    const std::string upd = R"({"update_id":74123,"message":{"message_id":9,"from":{"id":2094633908,"first_name":"Cyllah"},"chat":{"id":2094633908,"type":"private"},"date":1765000000,"text":"/start@PesaRailBot hello"}})";
    long updId = 0;
    size_t p, n;
    CHECK(findValue(upd, "update_id", p, n));
    updId = std::atol(upd.substr(p, n).c_str());
    CHECK(updId == 74123);
    std::string chat = jsonStr(upd, "chat");
    CHECK(jsonNum(chat, "id", 0) == 2094633908);
    CHECK(jsonNum(upd, "date", 0) == 1765000000);
    CHECK(jsonStr(upd, "text") == "/start@PesaRailBot hello");
    // escaped JSON string decoding
    const std::string esc = R"({"a":"line1\nline2 \"quoted\" \u00e9 emoji \ud83d\udcbc tail"})";
    CHECK(jsonStr(esc, "a") == "line1\nline2 \"quoted\" \xc3\xa9 emoji \xf0\x9f\x92\xbc tail");
    // quoted numbers come back clean
    const std::string amt = R"({"amount":"7694549.7700000","balance":" 12.5 "})";
    CHECK(jsonNumStr(amt, "amount") == "7694549.7700000");
    CHECK(jsonTrim(jsonNumStr(amt, "balance")) == "12.5");
    // firstArrayObject + forEachArrayObject
    const std::string arr = R"({"prices":[{"symbol":"XLM","usd":0.11},{"symbol":"PESA","usd":0.08}]})";
    std::string first = firstArrayObject(arr, "prices");
    CHECK(jsonStr(first, "symbol") == "XLM");
    int seen = 0; std::string second;
    forEachArrayObject(arr, "prices", [&](const std::string& o) {
        if (seen == 1) second = o;
        seen++; return true;
    });
    CHECK(seen == 2);
    CHECK(jsonStr(second, "symbol") == "PESA");
    // missing keys fall back
    CHECK(jsonStr(upd, "nope", "dflt") == "dflt");
    CHECK(jsonNum(upd, "nope", -1) == -1);
}

static void testJsonEscape() {
    CHECK(jsonEscape("plain") == "plain");
    CHECK(jsonEscape("a\"b\\c") == "a\\\"b\\\\c");
    CHECK(jsonEscape("x\ny") == "x\\ny");
    // raw UTF-8 emoji bytes must pass through untouched (valid JSON)
    const std::string emoji = "\xf0\x9f\x92\xbc wallet";
    CHECK(jsonEscape(emoji) == emoji);
    // the historic regression: literal backslash-x text (invalid JSON escape
    // source) must still be escaped as a literal backslash, never a control byte
    CHECK(jsonEscape("\\xf0 wallet") == "\\\\xf0 wallet");
}

static void testStrkey() {
    CHECK(validStrkeyG("GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M"));
    CHECK(validStrkeyG("GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC"));
    CHECK(validStrkeyG("GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI"));
    CHECK(!validStrkeyG("GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7N")); // bad checksum
    CHECK(!validStrkeyG("GSHORT"));                       // wrong length
    CHECK(!validStrkeyG("SAAAAA..."));                    // wrong version
    CHECK(!validStrkeyG(""));                             // empty
    std::string lower = "gcgeh2gsqu7applar7l2xzpbdwmb4jnwm2747myigo5ogr6p5br7m7m";
    CHECK(!validStrkeyG(lower));                          // case-sensitive alphabet
}

static void testCommandParse() {
    Command c = parseCommand("/start");
    CHECK(c.isCommand && c.cmd == "start" && c.arg.empty());
    c = parseCommand("/START");
    CHECK(c.isCommand && c.cmd == "start");
    c = parseCommand("/start@PesaRailBot");
    CHECK(c.isCommand && c.cmd == "start" && c.arg.empty());
    c = parseCommand("/link GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M");
    CHECK(c.cmd == "link" && c.arg == "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M");
    c = parseCommand("hello there");
    CHECK(!c.isCommand);
    c = parseCommand("/");
    CHECK(!c.isCommand);
}

static void testBidInversion() {
    // Horizon bid side (selling=native, buying=PESA) raw price is PESA-per-XLM.
    // Live book 2026-12-17: raw 1.3144232 → inverted 0.7608... matches the ask 0.76079.
    double inv = bidToXlmPerPesa(1.3144232);
    CHECK(inv > 0.7607 && inv < 0.7609);
    CHECK(bidToXlmPerPesa(0) == 0);
    CHECK(bidToXlmPerPesa(-1) == 0);
    // invariant: inverted bid must never sit ABOVE a normal ask (broken builds
    // produced bid/ask = 1.73 — a crossed book from a parsing bug)
    double ask = 0.76079;
    CHECK(bidToXlmPerPesa(1.3144232) <= ask * 1.0001);
}

static void testOracle() {
    // Real sample from the live book (2026-12-17): trades are 9 days old and
    // a live wall ask (0.76079) stands at the same level.
    const double DAY = 86400.0;
    std::vector<TradePx> trades = {
        {0.0000001, 0.00001,  9 * DAY},  // dust print 100 PESA for 0.00001 XLM
        {0.7613948, 2.5,      9 * DAY},
        {0.7623404, 2.5,      9.3 * DAY},
        {0.0000001, 0.0000001, 9.5 * DAY}, // dust print 1.02 PESA
        {0.7632638, 0.5918405, 9.6 * DAY},
        {0.7632638, 1.9081595, 9.7 * DAY},
    };
    PriceConfidence oc = pesaPriceFromTrades(trades);
    // dust filtered (both 1e-7 prints), median of clean ≈ 0.7623-0.7633,
    // but 9 days old → past the 7-day indicative line → NO_DATA from trades
    CHECK(oc.clean == 4);
    CHECK(oc.px > 0.76 && oc.px < 0.765);
    CHECK(std::strcmp(oc.tag, "NO_DATA") == 0);
    // ... yet the live wall ask corroborates the trade median within 3%
    // → WALL_LIVE basis at the ask (real market data, never FDV)
    oc = reconcileWithWall(oc, 0.76079);
    CHECK(std::strcmp(oc.tag, "WALL_LIVE") == 0);
    CHECK(oc.px > 0.7607 && oc.px < 0.7609);
    // a naked ask NOT corroborated by trades stays NO_DATA
    oc = reconcileWithWall(pesaPriceFromTrades(trades), 1.5);
    CHECK(std::strcmp(oc.tag, "NO_DATA") == 0);

    // fresh trades → LIVE
    std::vector<TradePx> fresh = {
        {0.7613948, 2.5, 3600.0}, {0.7623404, 2.5, 7200.0}, {0.7632638, 1.9, 10800.0},
    };
    oc = pesaPriceFromTrades(fresh);
    CHECK(std::strcmp(oc.tag, "LIVE") == 0 && oc.clean == 3 && oc.px > 0.76);

    // stale (between 24h and 72h) → STALE tag carries the price
    std::vector<TradePx> stale = { {0.7613948, 2.5, 2.9 * DAY} };
    oc = pesaPriceFromTrades(stale);
    CHECK(std::strcmp(oc.tag, "STALE") == 0 && oc.px > 0.76);

    // only dust → NO_DATA, no price invented
    std::vector<TradePx> onlyDust = { {0.0000001, 0.00001, 100.0} };
    oc = pesaPriceFromTrades(onlyDust);
    CHECK(oc.px == 0 && std::strcmp(oc.tag, "NO_DATA") == 0);

    // small-but-legitimate trades survive the proceeds floor (2 PESA ≈ 1.52 XLM)
    std::vector<TradePx> small = {
        {0.7613948, 1.52, 3600.0}, {0.7623404, 2.5, 7200.0}, {0.7632638, 1.9, 10800.0},
    };
    oc = pesaPriceFromTrades(small);
    CHECK(oc.clean == 3);

    // manipulation: a single wild print 5x the reference fails the band
    std::vector<TradePx> wild = {
        {0.7613948, 2.5, 3600.0}, {0.7623404, 2.5, 7200.0}, {3.8, 50.0, 10800.0},
    };
    oc = pesaPriceFromTrades(wild);
    CHECK(oc.clean == 2 && oc.px > 0.76 && oc.px < 0.77);

    // median helper
    CHECK(medianOf({1, 2, 3}) == 2);
    CHECK(medianOf({1, 2, 3, 4}) == 2.5);
    CHECK(medianOf({}) == 0);
}

static void testUsdSuffix() {
    double xlmUsd = 0.11428, pesaXlm = 0.76079;
    CHECK(usdSuffix("XLM", 100, xlmUsd, pesaXlm) == " (≈ $11.43)");
    CHECK(usdSuffix("PESA", 1000, xlmUsd, pesaXlm) == " (≈ $86.94)");
    CHECK(usdSuffix("PUSD", 100, xlmUsd, pesaXlm) == " (≈ $100.00)");
    CHECK(usdSuffix("USDT0", 5, xlmUsd, pesaXlm) == " (≈ $5.00)");
    // no clean trades → no fabricated USD for PESA
    CHECK(usdSuffix("PESA", 1000, xlmUsd, 0) == "");
    CHECK(usdSuffix("PESA", 0, xlmUsd, pesaXlm) == "");
}

static void testRegistry() {
    const std::string reg = R"({
  "schema": "mesh.botregistry/v1",
  "updatedAt": "2026-12-15T14:00:00Z",
  "links": [
    {"tgId": "2094633908", "address": "GDLOMWFPX65WWOPEA5CSC2N56ODNEN2TEFHJBDIK5Z3SIXQF5AKJLOKG"},
    {"tgId": "99000001", "address": "GD5ZK47MBLTLWCUARDMO7SXV2IOPJJZE3OYS6NSLBLYGGKQIHCMOIJX3"}
  ]
})";
    auto m = loadRegistry(reg);
    CHECK(m.size() == 2);
    CHECK(m["2094633908"] == "GDLOMWFPX65WWOPEA5CSC2N56ODNEN2TEFHJBDIK5Z3SIXQF5AKJLOKG");
    auto out = registryToJson(m, "2026-12-17T00:00:00Z");
    auto m2 = loadRegistry(out);
    CHECK(m2 == m); // round-trip
    CHECK(out.find("\"tgId\": \"2094633908\"") != std::string::npos);
    CHECK(loadRegistry("{}").empty());
    CHECK(loadRegistry("").empty());
}

int main() {
    testJsonHelpers();
    testJsonEscape();
    testStrkey();
    testCommandParse();
    testBidInversion();
    testOracle();
    testUsdSuffix();
    testRegistry();
    std::printf("mesh-relay-tests: %d passed, %d failed\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}
