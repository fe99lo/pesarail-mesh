// mesh-relay — the Telegram relay node of the mesh leg.
//
// The full Rust bot (pesarail-bot/ in the private engine repo) needs a host
// process and the Next.js API; with the Render leg suspended there is no host.
// This relay is the mesh-leg substitute: ONE invocation = ONE poll cycle (or a
// bounded loop of cycles), run by GitHub Actions (the "node" is every Actions
// runner that picks the job up — the distributed model). It answers commands
// from PUBLIC sources only: this repo's data/*.json snapshots and Stellar
// Horizon. Nothing is hardcoded — every command fetches live data; if a
// source is down the relay says so instead of substituting stale or
// fabricated numbers.
//
//   mesh-relay --offset-file .offset --registry data/bot-registry.json
//              --registry-dirty .registry-dirty [--loop-minutes 40]
//
// Env: TG_BOT_TOKEN (required; without it the tool exits 0 and says why),
//      MESH_BASE_URL    (default https://rectangle.co.ke),
//      MESH_MINIAPP_URL (default $MESH_BASE_URL/miniapp/).
//
// Commands: /start /help /app /prices /attestation /stats /link /balance
//           /history /whoami /id /bridge /mywallet /buy /send /sell /market
//           /howitworks /about /stake /unstake
//
// Chained-node design: with --loop-minutes N the node long-polls continuously
// for N minutes and exits; the workflow then dispatches the next node, so the
// bot answers in seconds around the clock. GitHub throttles frequent crons
// (measured: */5 ran ~10x in 3 days) — the chain replaces dead cron cadence.
// A 409 Conflict (two nodes racing) is handled by exiting cleanly: the other
// node is serving, the watchdog schedules the next slot.
//
// C++17 + libcurl only. The pure core lives in mesh-relay-lib.h (unit-tested).
// The token lives in env only; the poll offset lives in the Actions cache;
// the chat->address registry is committed to git ONLY when someone runs
// /link (git as the distributed database — every change is a public commit).

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <curl/curl.h>

#include "mesh-relay-lib.h"

using namespace meshrelay;

namespace {

std::string envOr(const char* name, const std::string& fallback) {
    const char* v = std::getenv(name);
    return (v && *v) ? std::string(v) : fallback;
}

std::string readFile(const std::string& path) {
    std::ifstream f(path);
    if (!f) return "";
    std::ostringstream ss; ss << f.rdbuf();
    return ss.str();
}

void writeFile(const std::string& path, const std::string& body) {
    std::ofstream f(path);
    if (!f) throw std::runtime_error("cannot write " + path);
    f << body;
}

long now() { return std::time(nullptr); }

// ---------- HTTP (libcurl) ----------

size_t curlWrite(char* ptr, size_t size, size_t nmemb, void* userdata) {
    static_cast<std::string*>(userdata)->append(ptr, size * nmemb);
    return size * nmemb;
}

std::string httpPost(const std::string& url, const std::string& body, long timeout = 40) {
    CURL* c = curl_easy_init();
    if (!c) throw std::runtime_error("curl init failed");
    std::string out;
    struct curl_slist* hdrs = nullptr;
    hdrs = curl_slist_append(hdrs, "Content-Type: application/json");
    curl_easy_setopt(c, CURLOPT_URL, url.c_str());
    curl_easy_setopt(c, CURLOPT_HTTPHEADER, hdrs);
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, body.c_str());
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, curlWrite);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &out);
    curl_easy_setopt(c, CURLOPT_TIMEOUT, timeout);
    curl_easy_setopt(c, CURLOPT_USERAGENT, "pesarail-mesh-relay/1.1");
    CURLcode rc = curl_easy_perform(c);
    long code = 0; curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
    curl_slist_free_all(hdrs); curl_easy_cleanup(c);
    if (rc != CURLE_OK) throw std::runtime_error(std::string("curl: ") + curl_easy_strerror(rc));
    if (code >= 400) throw std::runtime_error("HTTP " + std::to_string(code) + ": " + out.substr(0, 160));
    return out;
}

std::string httpGet(const std::string& url, long timeout = 25) {
    CURL* c = curl_easy_init();
    if (!c) throw std::runtime_error("curl init failed");
    std::string out;
    curl_easy_setopt(c, CURLOPT_URL, url.c_str());
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, curlWrite);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &out);
    curl_easy_setopt(c, CURLOPT_TIMEOUT, timeout);
    curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(c, CURLOPT_USERAGENT, "pesarail-mesh-relay/1.1");
    CURLcode rc = curl_easy_perform(c);
    long code = 0; curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
    curl_easy_cleanup(c);
    if (rc != CURLE_OK) throw std::runtime_error(std::string("curl: ") + curl_easy_strerror(rc));
    if (code >= 400) throw std::runtime_error("HTTP " + std::to_string(code));
    return out;
}

bool isConflict(const std::exception& e) {
    const std::string w = e.what();
    return w.find("409") != std::string::npos || w.find("Conflict") != std::string::npos
        || w.find("conflict") != std::string::npos;
}

// ---------- Telegram ----------

std::string tgCall(const std::string& token, const std::string& method, const std::string& body) {
    return httpPost("https://api.telegram.org/bot" + token + "/" + method, body);
}

void sendMessage(const std::string& token, long chatId, const std::string& text,
                 bool miniappButton, const std::string& miniappUrl) {
    std::ostringstream kb;
    kb << "\"reply_markup\":{\"inline_keyboard\":[[";
    if (miniappButton)
        kb << "{\"text\":\"" << "\xf0\x9f\x9a\x80 Open PesaRail"
           << "\",\"web_app\":{\"url\":\"" << jsonEscape(miniappUrl) << "\"}},";
    kb << "{\"text\":\"rectangle.co.ke\",\"url\":\"https://rectangle.co.ke\"}]]}";
    std::ostringstream body;
    body << "{\"chat_id\":" << chatId
         << ",\"text\":\"" << jsonEscape(text) << "\""
         << "," << kb.str() << "}";
    try { tgCall(token, "sendMessage", body.str()); }
    catch (...) {
        std::this_thread::sleep_for(std::chrono::seconds(3)); // 429 burst guard
        try { tgCall(token, "sendMessage", body.str()); } catch (...) {}
    }
}

// The original app menu (real UTF-8 emoji bytes — a past revision shipped
// literal "\x.." text inside JSON, which Telegram's parser rejected with
// HTTP 400, making every keyboard command look dead. Verified fixed here.)
const char* APP_MENU_JSON =
    "[[{\"text\":\"\xf0\x9f\x92\xbc My Wallet\",\"callback_data\":\"app:wallet\"},"
    "{\"text\":\"\xf0\x9f\x92\xb1 Buy PESA\",\"callback_data\":\"app:buy\"}],"
    "[{\"text\":\"\xf0\x9f\x93\xa4 Send\",\"callback_data\":\"app:send\"},"
    "{\"text\":\"\xf0\x9f\x93\x8a Market\",\"callback_data\":\"app:market\"}],"
    "[{\"text\":\"\xf0\x9f\x8e\xaf How it works\",\"callback_data\":\"app:guide\"},"
    "{\"text\":\"\xe2\x84\xb9\xef\xb8\x8f About\",\"callback_data\":\"app:about\"}]]";

void sendRawKeyboard(const std::string& token, long chatId, const std::string& text) {
    std::ostringstream body;
    body << "{\"chat_id\":" << chatId << ",\"text\":\"" << jsonEscape(text)
         << "\",\"reply_markup\":{\"inline_keyboard\":" << APP_MENU_JSON << "}}";
    try { tgCall(token, "sendMessage", body.str()); }
    catch (...) { std::this_thread::sleep_for(std::chrono::seconds(3)); try { tgCall(token, "sendMessage", body.str()); } catch (...) {} }
}

void answerCallback(const std::string& token, const std::string& cbId) {
    if (cbId.empty()) return;
    std::ostringstream body;
    body << "{\"callback_query_id\":\"" << jsonEscape(cbId) << "\"}";
    try { tgCall(token, "answerCallbackQuery", body.str()); } catch (...) {}
}

// ---------- PESA price oracle (Horizon, live) ----------

const char* PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";

double xlmUsdFromPrices(const std::string& mesh) {
    std::string p = httpGet(mesh + "/data/prices.json");
    size_t i = p.find("\"XLM\"");
    if (i != std::string::npos) {
        try { return std::stod(jsonTrim(jsonStr(p.substr(i, 200), "usd"))); } catch (...) {}
    }
    return 0;
}

double wallAskPrice() {
    try {
        std::string ob = httpGet("https://horizon.stellar.org/order_book?selling_asset_type=credit_alphanum4"
                                 "&selling_asset_code=PESA&selling_asset_issuer=" + std::string(PESA_ISSUER) +
                                 "&buying_asset_type=native");
        std::string askSide = firstArrayObject(ob, "asks");
        return jsonNum(askSide, "price", 0);
    } catch (...) { return 0; }
}

PriceConfidence pesaOracle() {
    std::string t = httpGet("https://horizon.stellar.org/trades?base_asset_type=credit_alphanum4"
                            "&base_asset_code=PESA&base_asset_issuer=" + std::string(PESA_ISSUER) +
                            "&counter_asset_type=native&limit=50&order=desc");
    std::vector<TradePx> trades;
    long nowTs = now();
    forEachArrayObject(t, "records", [&](const std::string& rec) {
        // price_r.n / price_r.d = counter(XLM) per base(PESA) — NOT d/n
        double n = jsonNum(rec, "n", 0), d = jsonNum(rec, "d", 0);
        double baseAmt = jsonNum(rec, "base_amount", 0);
        double counterAmt = jsonNum(rec, "counter_amount", 0);
        std::string closeAt = jsonStr(rec, "ledger_close_time");
        double age = 0;
        if (!closeAt.empty()) {
            std::tm tmv{};
            int y = 0, mo = 0, dy = 0, h = 0, mi = 0, sc = 0;
            if (std::sscanf(closeAt.c_str(), "%d-%d-%dT%d:%d:%d", &y, &mo, &dy, &h, &mi, &sc) == 6) {
                tmv.tm_year = y - 1900; tmv.tm_mon = mo - 1; tmv.tm_mday = dy;
                tmv.tm_hour = h; tmv.tm_min = mi; tmv.tm_sec = sc;
                std::time_t tt = timegm(&tmv);
                if (tt > 0 && tt <= nowTs) age = double(nowTs - tt);
            }
        }
        if (d > 0 && n > 0) {
            double px = n / d;
            trades.push_back({px, counterAmt, age});
            (void)baseAmt;
        }
        return trades.size() < 50;
    });
    // Reconcile with the live wall: stale trades (>7d) alone would read as
    // NO_DATA — but a live wall ask corroborated by the trade median within
    // 3% is real market data (the CEO's "real trades" standard), so it prices.
    PriceConfidence oc = pesaPriceFromTrades(trades);
    try {
        double wallAsk = wallAskPrice();
        return reconcileWithWall(oc, wallAsk);
    } catch (...) { return oc; }
}

// Live wall price text per the finance-reviewed spec: executed trades are the
// price basis (median), the wall ask is liquidity context, FDV is derived
// display-only. No FDV without a trade-derived price.
std::string wallPriceText(const std::string& mesh) {
    double xlmUsd = xlmUsdFromPrices(mesh);
    PriceConfidence oc = pesaOracle();

    std::string askSide;
    try {
        std::string ob = httpGet("https://horizon.stellar.org/order_book?selling_asset_type=credit_alphanum4"
                                 "&selling_asset_code=PESA&selling_asset_issuer=" + std::string(PESA_ISSUER) +
                                 "&buying_asset_type=native");
        askSide = firstArrayObject(ob, "asks");
    } catch (...) {}
    double wallAsk = jsonNum(askSide, "price", 0);
    double wallAmt = jsonNum(askSide, "amount", 0);

    std::ostringstream o;
    if (oc.px > 0 && std::strcmp(oc.tag, "NO_DATA") != 0) {
        std::string basis = (std::strcmp(oc.tag, "WALL_LIVE") == 0)
            ? "live wall ask corroborated by executed trades"
            : "median of last executed trades";
        o << "PESA: $" << fmt4(oc.px * (xlmUsd > 0 ? xlmUsd : 0))
          << " (" << fmt4(oc.px) << " XLM) - " << basis;
        if (xlmUsd > 0 && oc.ageSec > 3600)
            o << "\nas of " << (long)(oc.ageSec / 3600) << "h ago (" << oc.tag << ")";
        else if (xlmUsd == 0)
            o << "\n(XLM/USD feed unavailable - XLM figure is exact, USD pending)";
        if (wallAsk > 0) {
            o << "\nWall ask: " << fmt4(wallAsk) << " XLM/PESA";
            if (wallAmt > 0) o << " (" << fmt2(wallAmt) << " PESA deep - an offer, not a trade)";
        }
        if (xlmUsd > 0) {
            double fdv = oc.px * xlmUsd * 100000000.0;
            o << "\nFDV: $" << fmt2(fdv) << " = 100,000,000 PESA x $" << fmt4(oc.px * xlmUsd)
              << ". FDV is not market cap and not realizable value - only a fraction of supply sits in the book.";
        }
    } else {
        o << "PESA price: n/a - no clean trades in 7 days.";
        if (wallAsk > 0) {
            o << "\nLowest ask: " << fmt4(wallAsk) << " XLM"
              << (wallAmt > 0 ? " (" + fmt2(wallAmt) + " PESA wall - an offer, not a trade)" : "")
              << ". FDV withheld.";
        }
        o << "\nFill-desk window (100-10,000 PESA per fill) is the OTC door.";
    }
    return o.str();
}

// ---------- app surface (original bot menu, mesh leg) ----------

std::string balanceText(const std::string& addr); // defined below; used by appScreen

std::string appScreen(const std::string& route, const std::string& mesh,
                      const std::map<std::string, std::string>& registry, long chatId) {
    if (route == "wallet") {
        auto it = registry.find(std::to_string(chatId));
        std::ostringstream o;
        o << "\xf0\x9f\x92\xbc My Wallet (the original custodial wallet, not a new one)\n\n";
        if (it != registry.end()) {
            o << "Linked address:\n" << it->second << "\n\n" << balanceText(it->second) << "\n";
        } else {
            o << "Not linked yet. Every wallet ever created - via this bot or the web sign-in - still exists: link it once with /link G... and this chat reads it live. No new wallet needed.\n";
        }
        o << "\xe2\x9a\xa0\xef\xb8\x8f Only send assets PesaRail supports: PESA, PUSD, XLM, USDC, USDT0.";
        return o.str();
    }
    if (route == "buy") {
        std::ostringstream o;
        o << "\xf0\x9f\x92\xb1 Buy PESA\n\n" << wallPriceText(mesh)
          << "\n\nFill-desk window: 100-10,000 PESA per fill, settled on mainnet."
          << "\nTap Open PESA App below to buy with your own keys right in the app - signed in your browser, stamped on-chain.";
        return o.str();
    }
    if (route == "send") {
        return "\xf0\x9f\x93\xa4 Send\n\nTwo lanes, both yours:\n\n"
               "1 \xe2\x80\xa2 In-app lane (your keys, on-chain): open the app, unlock your PIN vault, and the Send tab signs and settles on mainnet - tx hash right in the app.\n\n"
               "2 \xe2\x80\xa2 Custodial lane (platform books): the desk executes it - state the amount and destination here; the CEO desk releases it via the same audit-chained rails the dashboard uses.\n\n"
               "Money moves like a message.";
    }
    if (route == "sell") {
        return "\xf0\x9f\x93\x89 Sell PESA\n\n"
               "Open the app, unlock your PIN vault, and the Sell tab places your sell offer on the open book - your price floor, your key, on-chain.\n\n"
               "Prefer the desk? State it here: amount + address (100-10,000 PESA per fill).";
    }
    if (route == "market") {
        std::ostringstream o;
        o << "\xf0\x9f\x93\x8a Market\n\n" << wallPriceText(mesh)
          << "\n\nPUSD - Rectangle's digital dollar: 1 PUSD targets $1.00, backed 1:1 by KES held in a licensed bank (settled first, minted second). Always worth $1.00 - a redemption peg, not a market print.\n\n"
          << "The wall is the always-open public door; the fill desk is the OTC door (100-10,000 PESA per fill).";
        return o.str();
    }
    if (route == "guide") {
        return "\xf0\x9f\x8e\xaf How PesaRail works - 4 steps\n\n"
               "1 \xe2\x80\xa2 Wallet - your wallet already exists if you joined via Telegram or the web. /link G... connects it here.\n"
               "2 \xe2\x80\xa2 Fund - receive PESA, PUSD, XLM, USDC, USDT0. Reserves are yours, refundable.\n"
               "3 \xe2\x80\xa2 Trade - the wall (public, any size the depth allows) + the fill desk (100-10,000 PESA per fill). Buy, sell, send, swap, stake and withdraw all run inside the app with your own keys.\n"
               "4 \xe2\x80\xa2 Use - PUSD is the money you spend; PESA is the stake you hold.\n\n"
               "Need help? Just type your question here - the CEO desk reads this bot.";
    }
    if (route == "about") {
        return "\xe2\x84\xb9\xef\xb8\x8f About Rectangle / PesaRail\n\n"
               "\xe2\x80\xa2 PESA - Rectangle's growth asset: fixed supply of 100,000,000, minted once at genesis, issuer locked. The price is discovered by the open market on real executed trades - it moves up AND down.\n"
               "\xe2\x80\xa2 PUSD - Rectangle's digital dollar: 1 PUSD targets $1.00 and is backed 1:1 by KES held in a licensed bank. Settled first, minted second. Pegged - always worth $1.00.\n"
               "\xe2\x80\xa2 Rule of thumb - PUSD is the money you spend (always $1). PESA is the stake you hold (price moves). They are different assets and never interchangeable.\n"
               "\xe2\x80\xa2 The wall - an always-open public ask on the Stellar orderbook. Anyone in the world can cross it - no account, no permission.\n\n"
               "This relay is the app on the open mesh: wallet, market, trades - every answer reads public ledgers.";
    }
    if (route == "stake") {
        return "\xf0\x9f\x92\xba Stake PESA\n\n"
               "Open the app's Stake tab, unlock your PIN vault, and stake signs itself: PESA goes to the escrow GA5IDSPHTSW6LUX2... with your memo STK-<addr>. Minimum 100 PESA, 7-day cooldown, position read straight from the ledger.\n\n"
               "Prefer the desk lane? State it here: /stake <amount>.";
    }
    if (route == "unstake") {
        return "\xf0\x9f\x93\xa4 Withdraw staked PESA\n\n"
               "Open the app's Withdraw tab: your positions are read live from the escrow ledger with their 7-day countdowns. When a position reads MATURED, tap WITHDRAW - the app signs your release request (memo UNSTK-<addr>) and the desk settles from escrow.\n\n"
               "Early requests are rejected by design - the cooldown is on-chain.";
    }
    return "";
}

// ---------- live-data formatters ----------

std::string pricesText(const std::string& mesh) {
    std::string p = httpGet(mesh + "/data/prices.json");
    std::ostringstream o;
    o << "Live rates (mesh relay, updated " << jsonStr(p, "updatedAt").substr(0, 16) << " UTC)\n\n";
    forEachArrayObject(p, "prices", [&](const std::string& entry) {
        std::string sym = jsonTrim(jsonStr(entry, "symbol"));
        double usd = jsonNum(entry, "usd", 0), kes = jsonNum(entry, "kes", 0);
        if (!sym.empty()) {
            o << sym << ": " << (usd > 0 ? "$" + fmt4(usd) : "n/a")
              << "  |  KSh " << (kes > 0 ? fmt2(kes) : "n/a");
            std::string basis = jsonStr(entry, "basis");
            if (sym == "PESA" && !basis.empty()) o << "\n   (" << basis << ")";
            o << "\n";
        }
        return true;
    });
    o << "\nSources: CoinGecko/Binance/CoinCap + open.er-api.com. PESA prices from real executed DEX trades only - a failed feed shows n/a, never fiction.";
    return o.str();
}

std::string attestationText(const std::string& mesh) {
    std::string a = httpGet(mesh + "/data/attestation.json");
    std::ostringstream o;
    o << "pUSD reserve attestation\n";
    o << "seq " << jsonStr(a, "seq") << " - period " << jsonStr(a, "period") << "\n";
    double fiat = jsonNum(a, "fiatBackingUsd", 0);
    if (fiat > 0) o << "fiat backing: $" << fmt2(fiat) << "\n";
    double cov = jsonNum(a, "coveragePct", 0);
    if (cov > 0) o << "coverage: " << fmt2(cov) << "%\n";
    std::string cv = jsonStr(a, "chainVerified");
    if (!cv.empty()) o << "chainVerified: " << cv << "\n";
    o << "\nFull snapshot: " << mesh << "/data/attestation.json";
    return o.str();
}

std::string statsText(const std::string& mesh) {
    // Public issuer identity (a public key, never a secret).
    const std::string ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC";
    std::string h = httpGet("https://horizon.stellar.org/assets?asset_code=PUSD&asset_issuer=" + ISSUER);
    std::string rec = firstArrayObject(h, "records");
    std::ostringstream o;
    o << "pUSD on Stellar public network (Horizon, live)\n";
    // Supply is the asset record's `amount`; holders are `num_accounts`.
    // (A past revision read balances.authorized - an account COUNT - and
    // printed it as the supply. Fixed.)
    double supply = 0;
    {
        std::string amt = jsonNumStr(rec, "amount", "");
        try { if (!amt.empty()) supply = std::stod(amt); } catch (...) { supply = 0; }
    }
    long holders = (long)jsonNum(rec, "num_accounts", 0);
    o << "authorized supply: " << (supply > 0 ? fmt2(supply) : "n/a") << "\n";
    o << "accounts holding: " << (holders > 0 ? std::to_string(holders) : "n/a") << "\n";
    try { o << "\n" << attestationText(mesh); }
    catch (...) { o << "\n(attestation snapshot unreachable right now)"; }
    return o.str();
}

std::string balanceText(const std::string& addr) {
    std::string h = httpGet("https://horizon.stellar.org/accounts/" + addr);
    double xlmUsd = 0, pesaXlm = 0;
    try {
        xlmUsd = xlmUsdFromPrices(envOr("MESH_BASE_URL", "https://rectangle.co.ke"));
        if (xlmUsd > 0) {
            PriceConfidence oc = pesaOracle();
            if (oc.px > 0 && std::strcmp(oc.tag, "NO_DATA") != 0) pesaXlm = oc.px;
        }
    } catch (...) {}
    std::ostringstream o;
    o << "Balances for " << addr.substr(0, 12) << "...\n";
    size_t bp = h.find("\"balances\"");
    if (bp == std::string::npos) return "balances unavailable";
    std::string rest = h.substr(bp);
    size_t i = rest.find('[');
    if (i == std::string::npos) return "balances unavailable";
    i++;
    bool any = false;
    while (i < rest.size() && rest[i] != ']') {
        while (i < rest.size() && rest[i] != '{' && rest[i] != ']') i++;
        if (rest[i] == ']') break;
        size_t e = skipValue(rest, i);
        std::string entry = rest.substr(i, e - i);
        std::string kind = jsonStr(entry, "asset_type");
        std::string code = (kind == "native") ? "XLM" : jsonStr(entry, "asset_code");
        std::string bal = jsonNumStr(entry, "balance", "");
        if (!code.empty() && !bal.empty()) {
            any = true;
            double amt = 0;
            try { amt = std::stod(bal); } catch (...) {}
            o << code << ": " << bal << usdSuffix(code, amt, xlmUsd, pesaXlm) << "\n";
        }
        i = e;
    }
    if (!any) o << "(no balances)\n";
    if (pesaXlm > 0)
        o << "\nValued at indicative DEX median; realizable value may be lower on thin liquidity.";
    return o.str();
}

std::string historyText(const std::string& addr) {
    std::string h = httpGet("https://horizon.stellar.org/accounts/" + addr + "/payments?limit=6&order=desc");
    std::ostringstream o;
    o << "Latest activity for " << addr.substr(0, 12) << "...\n";
    bool any = false;
    forEachArrayObject(h, "records", [&](const std::string& entry) {
        std::string amount = jsonNumStr(entry, "amount", "");
        std::string kind = jsonStr(entry, "asset_type");
        std::string code = (kind == "native") ? "XLM" : jsonStr(entry, "asset_code");
        std::string type = jsonStr(entry, "type");
        std::string src = jsonStr(entry, "source_account");
        std::string to = jsonStr(entry, "to");
        if (!amount.empty()) {
            any = true;
            o << (type == "payment" ? "payment" : type) << " " << amount << " " << (code.empty() ? "asset" : code);
            if (!to.empty() && to == addr) o << "  <- in";
            else if (!src.empty() && src == addr) o << "  -> out";
            o << "\n";
            std::string txh = jsonStr(entry, "transaction_hash");
            if (txh.size() > 10)
                o << "    https://stellar.expert/explorer/public/tx/" << txh << "\n";
        }
        return true;
    });
    if (!any) o << "(no recent payments found)\n";
    return o.str();
}

std::string bridgeText(const std::string& mesh) {
    std::string t = httpGet(mesh + "/data/ton-bridge.json");
    std::ostringstream o;
    o << "TON bridge status\n";
    o << "chain head seqno: " << (long)jsonNum(t, "chainHeadSeqno") << "\n";
    o << "custody: " << (jsonStr(t, "custodyProvisioned") == "true" ? "provisioned" : "pending ceremony") << "\n";
    std::string ca = jsonStr(t, "custodyAddress");
    if (!ca.empty() && ca != "null") o << "deposit address: " << ca << "\n";
    o << "spec: " << mesh << "/TON_BRIDGE.md";
    return o.str();
}

} // namespace

int main(int argc, char** argv) {
    std::string offsetFile, registryPath, registryDirty;
    long loopMinutes = 0;
    for (int i = 1; i + 1 < argc; i += 2) {
        std::string k = argv[i];
        if (k == "--offset-file") offsetFile = argv[i + 1];
        else if (k == "--registry") registryPath = argv[i + 1];
        else if (k == "--registry-dirty") registryDirty = argv[i + 1];
        else if (k == "--loop-minutes") loopMinutes = std::atol(argv[i + 1]);
    }
    std::string token = envOr("TG_BOT_TOKEN", "");
    std::string mesh = envOr("MESH_BASE_URL", "https://rectangle.co.ke");
    if (!mesh.empty() && mesh.back() == '/') mesh.pop_back();
    std::string miniapp = envOr("MESH_MINIAPP_URL", mesh + "/miniapp/");

    if (token.empty()) {
        std::printf("TG_BOT_TOKEN not set - relay node idles honestly (exit 0).\n");
        return 0;
    }

    curl_global_init(CURL_GLOBAL_DEFAULT);

    long offset = 0;
    try { offset = std::stol(jsonTrim(readFile(offsetFile))); } catch (...) { offset = 0; }
    bool coldStart = (offset == 0);
    long cutoff = now() - 3600; // cold start: ignore updates older than 1h

    std::map<std::string, std::string> registry;
    if (!registryPath.empty()) registry = loadRegistry(readFile(registryPath));
    bool registryChanged = false;

    long deadline = now() + loopMinutes * 60;
    long maxId = offset;
    int cycles = 0, processedTotal = 0;

    while (true) {
        std::ostringstream body;
        body << "{\"offset\":" << (offset + 1) << ",\"timeout\":25,\"allowed_updates\":[\"message\",\"callback_query\"]}";
        std::string updates;
        try {
            updates = tgCall(token, "getUpdates", body.str());
        } catch (const std::exception& e) {
            if (isConflict(e)) {
                std::printf("getUpdates 409 conflict - another relay node is polling; exiting cleanly.\n");
                break;
            }
            std::printf("getUpdates failed: %s\n", e.what());
            std::this_thread::sleep_for(std::chrono::seconds(5));
            break;
        }

        size_t u = 0;
        int processed = 0;
        while (true) {
            size_t rp, rn;
            if (!findValue(updates.substr(u), "update_id", rp, rn)) break;
            long updId = std::atol(updates.substr(u + rp, rn).c_str());
            if (updId > maxId) maxId = updId;
            size_t nextU = updates.find("\"update_id\"", u + rp + rn);
            size_t endIdx = (nextU == std::string::npos) ? updates.size() : nextU;
            std::string chunk = updates.substr(u + rp + rn, endIdx - (u + rp + rn));
            u = endIdx;

            double msgDate = jsonNum(chunk, "date", 0);
            if (coldStart && msgDate > 0 && msgDate < cutoff) continue;

            // chat id: parse inside the "chat" object, never from.id
            std::string chatObj = jsonStr(chunk, "chat");
            long chatId = (chatObj.size() > 2) ? (long)jsonNum(chatObj, "id", 0) : 0;
            if (chatId == 0) continue;

            if (chunk.find("\"callback_query\"") != std::string::npos) {
                std::string cbId = jsonStr(chunk, "callback_query_id");
                size_t dp, dn;
                std::string data;
                if (findValue(chunk, "data", dp, dn)) data = jsonTrim(chunk.substr(dp, dn));
                if (data.rfind("app:", 0) == 0) {
                    answerCallback(token, cbId);
                    try {
                        std::string route = data.substr(4);
                        size_t sp2 = route.find_first_of(" \n");
                        if (sp2 != std::string::npos) route = route.substr(0, sp2);
                        std::string screen = appScreen(route, mesh, registry, chatId);
                        if (!screen.empty()) sendRawKeyboard(token, chatId, screen);
                    } catch (...) { sendRawKeyboard(token, chatId, "Upstream source failed - try again shortly. The relay never substitutes stale data."); }
                    processed++;
                }
                continue;
            }
            std::string text = jsonStr(chunk, "text");
            if (text.empty()) continue;
            Command c = parseCommand(text);
            if (!c.isCommand) continue;
            const std::string& cmd = c.cmd;
            const std::string& arg = jsonTrim(c.arg);
            processed++;

            std::string reply;
            bool showMiniapp = false;
            try {
                if (cmd == "start" || cmd == "star" || cmd == "help" || cmd == "menu") { // "star" catches the common typo
                    reply = "\xf0\x9f\x91\x8b Welcome to the PESA app. This bot is the whole app - wallet, market, trades and support in one place.\n\n"
                            "Supply: 100,000,000 PESA, provably fixed (issuer locked).\n\n"
                            "/mywallet - your wallet (the original one - never a new address)\n"
                            "/buy - Buy PESA (wall + fill desk, live)\n"
                            "/send - the send lanes\n"
                            "/market - Market (wall price, PUSD window)\n"
                            "/howitworks - the 4 steps\n"
                            "/about - PESA vs PUSD - know the difference\n"
                            "/app - open the PESA App (full UI)\n"
                            "/link G... /whoami /balance /history /prices /stats /bridge\n"
                            "/stake /unstake /sell\n\n"
                            "One identity everywhere: link your address once and the same wallet works on rectangle.co.ke and here.";
                    showMiniapp = true;
                } else if (cmd == "app" || cmd == "miniapp") {
                    reply = "PESA App mini app:\n" + miniapp + "\n\nBuy, sell, send, swap, stake and withdraw all run inside it with your own keys - signed in your browser, stamped on-chain. Also on the menu button below.";
                    showMiniapp = true;
                } else if (cmd == "prices") {
                    reply = pricesText(mesh);
                } else if (cmd == "attestation") {
                    reply = attestationText(mesh);
                } else if (cmd == "stats") {
                    reply = statsText(mesh);
                } else if (cmd == "link") {
                    if (!validStrkeyG(arg)) {
                        reply = "That is not a valid Stellar public key (G + 56-check base32). Copy it from the wallet app - it starts with G and is exactly 56 chars.";
                    } else {
                        registry[std::to_string(chatId)] = arg;
                        registryChanged = true;
                        reply = "Linked " + arg.substr(0, 12) + "... to this chat.\n/balance now reads it live from Horizon. The link is a public git commit - no secrets involved.";
                    }
                } else if (cmd == "whoami") {
                    auto it = registry.find(std::to_string(chatId));
                    if (it != registry.end()) {
                        reply = "This chat is linked to " + it->second + "\n/balance and /history read it live. /link G... to switch addresses.";
                    } else {
                        reply = "No address linked yet. Send /link GXXXX... (56 chars, starts with G) - create one with /app if you need a wallet.";
                        showMiniapp = true;
                    }
                } else if (cmd == "id") {
                    reply = "Your mesh identity on this relay: chat " + std::to_string(chatId) + "\n"
                            "Link your Stellar address with /link G... - the same address is your wallet on rectangle.co.ke and in the mini app.";
                } else if (cmd == "history") {
                    std::string addr = arg;
                    if (addr.empty()) {
                        auto it = registry.find(std::to_string(chatId));
                        if (it != registry.end()) addr = it->second;
                    }
                    if (addr.empty()) reply = "No address linked. Send /link GXXXX... first (or /history GXXXX...).";
                    else reply = historyText(addr);
                } else if (cmd == "balance") {
                    std::string addr = arg;
                    if (addr.empty()) {
                        auto it = registry.find(std::to_string(chatId));
                        if (it != registry.end()) addr = it->second;
                    }
                    if (addr.empty()) reply = "No address linked. Send /link GXXXX... first (or /balance GXXXX...).";
                    else reply = balanceText(addr);
                } else if (cmd == "bridge") {
                    reply = bridgeText(mesh);
                } else if (cmd == "mywallet" || cmd == "buy" || cmd == "send" || cmd == "sell"
                        || cmd == "market" || cmd == "howitworks" || cmd == "about"
                        || cmd == "stake" || cmd == "unstake") {
                    std::string route = cmd;
                    if (cmd == "mywallet") route = "wallet";
                    reply = appScreen(route, mesh, registry, chatId);
                    sendRawKeyboard(token, chatId, reply);
                    continue;
                } else {
                    // unknown command: one gentle hint
                    reply = "That command is not one of mine yet - /menu lists everything I answer (it includes /mywallet, /buy, /send, /market, /history, /link, /bridge, /stake, /unstake).";
                    sendMessage(token, chatId, reply, false, miniapp);
                    continue;
                }
            } catch (const std::exception& e) {
                reply = "Upstream source failed (" + std::string(e.what()) + "). The relay never substitutes stale or fabricated data - try again shortly.";
            }
            sendMessage(token, chatId, reply, showMiniapp, miniapp);
        }

        processedTotal += processed;
        cycles++;
        if (maxId > offset && !offsetFile.empty()) {
            writeFile(offsetFile, std::to_string(maxId)); // durable after every cycle
            offset = maxId;
            coldStart = false;
        }
        if (loopMinutes <= 0 || now() >= deadline || cycles >= 400) break;
    }

    if (registryChanged && !registryDirty.empty()) {
        writeFile(registryDirty, registryToJson(registry, isoNow(now())));
    }

    std::printf("node done: offset=%ld, cycles=%d, %d commands answered%s\n",
                maxId, cycles, processedTotal, registryChanged ? " - registry changed" : "");
    curl_global_cleanup();
    return 0;
}
