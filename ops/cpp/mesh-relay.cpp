// mesh-relay — the Telegram relay node of the mesh leg.
//
// The full Rust bot (pesarail-bot/ in the private engine repo) needs a host
// process and the Next.js API; with the Render leg suspended there is no host.
// This relay is the mesh-leg substitute: ONE invocation = ONE poll cycle, run
// on a schedule by GitHub Actions (the "node" is every Actions runner that
// picks the job up — the distributed model). It answers commands from PUBLIC
// sources only: this repo's data/*.json snapshots and Stellar Horizon.
// Nothing is hardcoded — every command fetches live data; if a source is down
// the relay says so instead of substituting stale or fabricated numbers.
//
//   mesh-relay --offset-file .offset --registry data/bot-registry.json
//              --registry-dirty .registry-dirty
//
// Env: TG_BOT_TOKEN (required; without it the tool exits 0 and says why),
//      MESH_BASE_URL    (default https://rectangle.co.ke),
//      MESH_MINIAPP_URL (default $MESH_BASE_URL/miniapp/).
//
// Commands: /start /help /app /prices /attestation /stats /link /balance /bridge
//
// C++17 + libcurl only. JSON parsing is shape-scoped (known endpoints, known
// fields) — the same zero-dependency discipline as ops/cpp/stellar-set-domain.
// The token lives in env only; the poll offset lives in the Actions cache;
// the chat->address registry is committed to git ONLY when someone runs
// /link (git as the distributed database — every change is a public commit).

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fstream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <chrono>
#include <vector>

#include <curl/curl.h>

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

// ---------- minimal JSON helpers (shape-scoped) ----------

size_t skipValue(const std::string& s, size_t i) {
    while (i < s.size() && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) i++;
    if (i >= s.size()) return i;
    if (s[i] == '"') { i++; while (i < s.size() && s[i] != '"') { if (s[i] == '\\') i++; i++; } return i + 1; }
    if (s[i] == '{' || s[i] == '[') {
        int depth = 0; bool inStr = false;
        for (; i < s.size(); i++) {
            char c = s[i];
            if (inStr) { if (c == '\\') { i++; } else if (c == '"') inStr = false; continue; }
            if (c == '"') inStr = true;
            else if (c == '{' || c == '[') depth++;
            else if (c == '}' || c == ']') { depth--; if (depth == 0) return i + 1; }
        }
        return i;
    }
    while (i < s.size() && s[i] != ',' && s[i] != '}' && s[i] != ']') i++;
    return i;
}

bool findValue(const std::string& s, const std::string& key, size_t& start, size_t& len) {
    std::string pat = "\"" + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return false;
    p += pat.size();
    while (p < s.size() && (s[p] == ' ' || s[p] == ':')) p++;
    size_t e = skipValue(s, p);
    if (e <= p) return false;
    start = p; len = e - p;
    return true;
}

std::string jsonStr(const std::string& s, const std::string& key, const std::string& dflt = "") {
    size_t p, n;
    if (!findValue(s, key, p, n)) return dflt;
    std::string v = s.substr(p, n);
    if (!v.empty() && v.front() == '"') {
        v = v.substr(1, v.size() - (v.back() == '"' ? 2 : 1));
        std::string out; out.reserve(v.size());
        for (size_t i = 0; i < v.size(); i++) {
            if (v[i] == '\\' && i + 1 < v.size()) { i++; out += (v[i] == 'n') ? '\n' : v[i]; }
            else out += v[i];
        }
        return out;
    }
    return v;
}

double jsonNum(const std::string& s, const std::string& key, double dflt = 0) {
    size_t p, n;
    if (!findValue(s, key, p, n)) return dflt;
    try { return std::stod(s.substr(p, n)); } catch (...) { return dflt; }
}

std::string jsonTrim(const std::string& v) {
    size_t a = v.find_first_not_of(" \t\r\n");
    size_t b = v.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : v.substr(a, b - a + 1);
}

// First object of the array that follows `arrayKey`.
std::string firstArrayObject(const std::string& s, const std::string& arrayKey) {
    std::string pat = "\"" + arrayKey + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return "";
    size_t a = s.find('[', p);
    if (a == std::string::npos) return "";
    size_t i = a + 1;
    while (i < s.size() && s[i] != '{' && s[i] != ']') i++;
    if (i >= s.size() || s[i] == ']') return "";
    size_t e = skipValue(s, i);
    return s.substr(i, e - i);
}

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
    curl_easy_setopt(c, CURLOPT_USERAGENT, "pesarail-mesh-relay/1.0");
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
    curl_easy_setopt(c, CURLOPT_USERAGENT, "pesarail-mesh-relay/1.0");
    CURLcode rc = curl_easy_perform(c);
    long code = 0; curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
    curl_easy_cleanup(c);
    if (rc != CURLE_OK) throw std::runtime_error(std::string("curl: ") + curl_easy_strerror(rc));
    if (code >= 400) throw std::runtime_error("HTTP " + std::to_string(code));
    return out;
}

// ---------- Telegram ----------

std::string jsonEscape(const std::string& s) {
    std::string o; o.reserve(s.size() + 16);
    for (char ch : s) {
        switch (ch) {
            case '\\': o += "\\\\"; break;
            case '"':  o += "\\\""; break;
            case '\n': o += "\\n";  break;
            case '\r': o += "\\r";  break;
            case '\t': o += "\\t";  break;
            default:   o += ch;
        }
    }
    return o;
}

std::string tgCall(const std::string& token, const std::string& method, const std::string& body) {
    return httpPost("https://api.telegram.org/bot" + token + "/" + method, body);
}

void sendMessage(const std::string& token, long chatId, const std::string& text,
                 bool miniappButton, const std::string& miniappUrl) {
    std::ostringstream kb;
    kb << "\"reply_markup\":{\"inline_keyboard\":[[";
    if (miniappButton)
        kb << "{\"text\":\"Open pUSD Wallet\",\"web_app\":{\"url\":\""
           << jsonEscape(miniappUrl) << "\"}},";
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

// ---------- Stellar strkey validation (CRC16-XModem, zero deps) ----------

const char* B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

bool validStrkeyG(const std::string& s) {
    if (s.size() != 56 || s[0] != 'G') return false;
    unsigned acc = 0; int bits = 0;
    std::vector<unsigned char> raw; raw.reserve(35);
    for (char ch : s) {
        const char* p = std::strchr(B32, ch);
        if (!p || ch == '\0') return false;
        acc = (acc << 5) | (unsigned)(p - B32); bits += 5;
        if (bits >= 8) { bits -= 8; raw.push_back((acc >> bits) & 0xFF); }
    }
    // 56 chars * 5 bits = 280 bits = 35 bytes: 1 version + 32 key + 2 CRC
    if (raw.size() != 35) return false;
    if (raw[0] != (6 << 3)) return false; // strkey version byte: ed25519 public key
    unsigned crc = 0;
    for (int i = 0; i < 33; i++) {
        crc ^= (unsigned)raw[i] << 8;
        for (int b = 0; b < 8; b++)
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    unsigned want = ((unsigned)raw[34] << 8) | raw[33]; // strkey stores CRC little-endian
    return crc == want;
}


// ---------- the PESA app surface (original bot menu, mesh leg) ----------
// forward declarations - formatters and balanceText live below this block
std::string fmt2(double v);
std::string fmt4(double v);
std::string balanceText(const std::string& addr);

static const char* APP_MENU_JSON =
    "[[{\"text\":\"\\xf0\\x9f\\x92\\xbc My Wallet\",\"callback_data\":\"app:wallet\"},"
    "{\"text\":\"\\xf0\\x9f\\x92\\xb1 Buy PESA\",\"callback_data\":\"app:buy\"}],"
    "[{\"text\":\"\\xf0\\x9f\\x93\\xa4 Send\",\"callback_data\":\"app:send\"},"
    "{\"text\":\"\\xf0\\x9f\\x93\\x8a Market\",\"callback_data\":\"app:market\"}],"
    "[{\"text\":\"\\xf0\\x9f\\x8e\\xaf How it works\",\"callback_data\":\"app:guide\"},"
    "{\"text\":\"\\xe2\\x84\\xb9\\xef\\xb8\\x8f About\",\"callback_data\":\"app:about\"}]]";

void sendAppKeyboard(const std::string& token, long chatId, const std::string& text,
                     bool miniappButton, const std::string& miniappUrl) {
    std::ostringstream body;
    body << "{\"chat_id\":" << chatId << ",\"text\":\"" << jsonEscape(text) << "\"";
    std::ostringstream kb;
    kb << "\"reply_markup\":{\"inline_keyboard\":[";
    if (miniappButton)
        kb << "[{\"text\":\"\\xf0\\x9f\\x9a\\x80 Open PESA App\",\"web_app\":{\"url\":\""
           << jsonEscape(miniappUrl) << "\"}}],";
    kb << "{\"text\":\"\\xf0\\x9f\\x9a\\x87 rectangle.co.ke\",\"url\":\"https://rectangle.co.ke\"}]}";
    body << "," << kb.str() << "}";
    try { tgCall(token, "sendMessage", body.str()); }
    catch (...) { std::this_thread::sleep_for(std::chrono::seconds(3)); try { tgCall(token, "sendMessage", body.str()); } catch (...) {} }
}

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

// live wall price: best ask on the PESA/XLM orderbook (the wall), Horizon
std::string wallPriceText(const std::string& mesh) {
    const std::string ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
    std::string ob = httpGet("https://horizon.stellar.org/order_book?selling_asset_type=credit_alphanum4"
                             "&credit_alphanum_code=PESA&selling_asset_issuer=" + ISSUER + "&buying_asset_type=native");
    std::string asks = jsonStr(ob, "asks");
    double wall = 0, wallAmt = 0;
    if (!asks.empty()) {
        size_t rp, rn;
        if (findValue(asks, "price", rp, rn)) {
            try { wall = std::stod(jsonTrim(asks.substr(rp, rn))); } catch (...) {}
        }
        if (findValue(asks, "amount", rp, rn)) {
            try { wallAmt = std::stod(jsonTrim(asks.substr(rp, rn))); } catch (...) {}
        }
    }
    double xlmUsd = 0;
    std::string p = httpGet(mesh + "/data/prices.json");
    size_t i = p.find("\"XLM\"");
    if (i != std::string::npos) {
        try { xlmUsd = std::stod(jsonTrim(jsonStr(p.substr(i, 200), "usd"))); } catch (...) {}
    }
    std::ostringstream o;
    if (wall > 0) {
        o << "The wall: " << fmt4(wall) << " XLM/PESA";
        if (wallAmt > 0) o << " (" << fmt2(wallAmt) << " PESA deep at the ask)";
        if (xlmUsd > 0) {
            o << " - about $" << fmt2(wall * xlmUsd) << " per PESA";
            o << "\nFDV: $" << fmt2(wall * xlmUsd * 100000000.0) << " on the fixed 100,000,000 supply";
        }
    } else {
        o << "The wall orderbook is empty right now - the fill desk window (100-10,000 PESA per fill) is the OTC door.";
    }
    return o.str();
}

std::string appScreen(const std::string& route, const std::string& mesh,
                      const std::map<std::string, std::string>& registry, long chatId) {
    if (route == "wallet") {
        auto it = registry.find(std::to_string(chatId));
        std::ostringstream o;
        o << "\\xf0\\x9f\\x92\\xbc My Wallet (the original custodial wallet, not a new one)\n\n";
        if (it != registry.end()) {
            o << "Linked address:\n" << it->second << "\n\n" << balanceText(it->second) << "\n";
        } else {
            o << "Not linked yet. Every wallet ever created - via this bot or the web sign-in - still exists: link it once with /link G... and this chat reads it live. No new wallet needed.\n";
        }
        o << "\\xe2\\x9a\\xa0\\xef\\xb8\\x8f Only send assets PesaRail supports: PESA, PUSD, XLM, USDC, USDT0.";
        return o.str();
    }
    if (route == "buy") {
        std::ostringstream o;
        o << "\\xf0\\x9f\\x92\\xb1 Buy PESA\n\n" << wallPriceText(mesh)
          << "\n\nFill-desk window: 100-10,000 PESA per fill, settled on mainnet."
          << "\nTap Open PESA App below to buy with PUSD, USDC, USDT0 or XLM in one tap.";
        return o.str();
    }
    if (route == "send") {
        return "\\xf0\\x9f\\x93\\xa4 Send\n\nTwo lanes, both yours:\n\n"
               "1 \\xe2\\x80\\xa2 Linked address lane: /history and /balance already read your wallet live. On-chain sends from your own keys work from any Stellar wallet app.\n\n"
               "2 \\xe2\\x80\\xa2 Custodial lane (platform books): the desk executes it - state the amount and destination here; the CEO desk releases it via the same audit-chained rails the dashboard uses.\n\n"
               "Money moves like a message.";
    }
    if (route == "market") {
        std::ostringstream o;
        o << "\\xf0\\x9f\\x93\\x8a Market\n\n" << wallPriceText(mesh)
          << "\n\nPUSD - Rectangle's digital dollar: 1 PUSD targets $1.00, backed 1:1 by KES held in a licensed bank (settled first, minted second). Always worth $1.00.\n\n"
          << "The wall is the always-open public door; the fill desk is the OTC door (100-10,000 PESA per fill).";
        return o.str();
    }
    if (route == "guide") {
        return "\\xf0\\x9f\\x8e\\xaf How PesaRail works - 4 steps\n\n"
               "1 \\xe2\\x80\\xa2 Wallet - your wallet already exists if you joined via Telegram or the web. /link G... connects it here.\n"
               "2 \\xe2\\x80\\xa2 Fund - receive PESA, PUSD, XLM, USDC, USDT0. Reserves are yours, refundable.\n"
               "3 \\xe2\\x80\\xa2 Trade - the wall (public, any size the depth allows) + the fill desk (100-10,000 PESA per fill).\n"
               "4 \\xe2\\x80\\xa2 Use - PUSD is the money you spend; PESA is the stake you hold.\n\n"
               "Need help? Just type your question here - the CEO desk reads this bot.";
    }
    if (route == "about") {
        return "\\xe2\\x84\\xb9\\xef\\xb8\\x8f About Rectangle / PesaRail\n\n"
               "\\xe2\\x80\\xa2 PESA - Rectangle's growth asset: fixed supply of 100,000,000, minted once at genesis, issuer locked. The price is discovered by the open market - it moves up AND down.\n"
               "\\xe2\\x80\\xa2 PUSD - Rectangle's digital dollar: 1 PUSD targets $1.00 and is backed 1:1 by KES held in a licensed bank. Settled first, minted second. Pegged - always worth $1.00.\n"
               "\\xe2\\x80\\xa2 Rule of thumb - PUSD is the money you spend (always $1). PESA is the stake you hold (price moves). They are different assets and never interchangeable.\n"
               "\\xe2\\x80\\xa2 The wall - an always-open public ask on the Stellar orderbook. Anyone in the world can cross it - no account, no permission.\n\n"
               "This relay is the app on the open mesh: wallet, market, trades - every answer reads public ledgers.";
    }
    return "";
}

// ---------- formatters (live data only, no fallbacks) ----------

std::string fmt2(double v) { char b[64]; std::snprintf(b, sizeof b, "%.2f", v); return b; }
std::string fmt4(double v) { char b[64]; std::snprintf(b, sizeof b, "%.4f", v); return b; }

std::string pricesText(const std::string& mesh) {
    std::string p = httpGet(mesh + "/data/prices.json");
    std::ostringstream o;
    o << "Live rates (mesh relay, updated " << jsonStr(p, "updatedAt").substr(0, 16) << " UTC)\n\n";
    size_t pp = p.find("\"prices\"");
    size_t a = (pp == std::string::npos) ? std::string::npos : p.find('[', pp);
    if (a != std::string::npos) {
        size_t i = a + 1;
        while (i < p.size() && p[i] != ']') {
            while (i < p.size() && p[i] != '{' && p[i] != ']') i++;
            if (p[i] == ']') break;
            size_t e = skipValue(p, i);
            std::string entry = p.substr(i, e - i);
            std::string sym = jsonTrim(jsonStr(entry, "symbol"));
            double usd = jsonNum(entry, "usd", 0), kes = jsonNum(entry, "kes", 0);
            if (!sym.empty())
                o << sym << ": $" << (usd > 0 ? fmt4(usd) : "n/a")
                  << "  |  KSh " << (kes > 0 ? fmt2(kes) : "n/a") << "\n";
            i = e;
        }
    }
    o << "\nSources: CoinGecko/Binance/CoinCap + open.er-api.com. Nothing is hardcoded - a failed feed shows n/a, never fiction.";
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
    std::string accObj = jsonStr(rec, "accounts");
    long accounts = (accObj.size() > 2) ? (long)jsonNum(accObj, "authorized", 0) : 0;
    double supply = 0;
    {
        size_t bp = rec.find("\"balances\"");
        if (bp != std::string::npos) {
            // Horizon returns amount fields as quoted strings — parse via jsonStr
            std::string bal = jsonTrim(jsonStr(rec.substr(bp, 260), "authorized"));
            try { supply = std::stod(bal); } catch (...) { supply = 0; }
        }
    }
    o << "authorized supply: " << (supply > 0 ? fmt2(supply) : "n/a") << "\n";
    o << "accounts holding: " << accounts << "\n";
    try { o << "\n" << attestationText(mesh); }
    catch (...) { o << "\n(attestation snapshot unreachable right now)"; }
    return o.str();
}

std::string balanceText(const std::string& addr) {
    std::string h = httpGet("https://horizon.stellar.org/accounts/" + addr);
    std::ostringstream o;
    o << "Balances for " << addr.substr(0, 12) << "...\n";
    size_t bp = h.find("\"balances\"");
    if (bp == std::string::npos) return "balances unavailable";
    std::string rest = h.substr(bp);
    size_t i = rest.find('[');
    if (i == std::string::npos) return "balances unavailable";
    i++;
    while (i < rest.size() && rest[i] != ']') {
        while (i < rest.size() && rest[i] != '{' && rest[i] != ']') i++;
        if (rest[i] == ']') break;
        size_t e = skipValue(rest, i);
        std::string entry = rest.substr(i, e - i);
        std::string kind = jsonStr(entry, "asset_type");
        std::string code = (kind == "native") ? "XLM" : jsonStr(entry, "asset_code");
        std::string bal = jsonTrim(jsonStr(entry, "balance"));
        if (!code.empty()) o << code << ": " << bal << "\n";
        i = e;
    }
    return o.str();
}

/* last payments for an address (public Horizon, read-only) */
std::string historyText(const std::string& addr) {
    std::string h = httpGet("https://horizon.stellar.org/accounts/" + addr + "/payments?limit=6&order=desc");
    std::ostringstream o;
    o << "Latest activity for " << addr.substr(0, 12) << "...\n";
    bool any = false;
    size_t i = h.find("\"records\"");
    if (i != std::string::npos) {
        std::string rest = h.substr(i);
        size_t p = rest.find('[');
        p++;
        while (p < rest.size() && rest[p] != ']') {
            while (p < rest.size() && rest[p] != '{' && rest[p] != ']') p++;
            if (rest[p] == ']') break;
            size_t e = skipValue(rest, p);
            std::string entry = rest.substr(p, e - p);
            std::string amount = jsonTrim(jsonStr(entry, "amount"));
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
            p = e;
        }
    }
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

// ---------- registry (git as database) ----------

std::map<std::string, std::string> loadRegistry(const std::string& path) {
    std::map<std::string, std::string> m;
    std::string j = readFile(path);
    if (j.empty()) return m;
    size_t lp = j.find("\"links\"");
    if (lp == std::string::npos) return m;
    std::string rest = j.substr(lp);
    size_t i = rest.find('[');
    if (i == std::string::npos) return m;
    i++;
    while (i < rest.size() && rest[i] != ']') {
        while (i < rest.size() && rest[i] != '{' && rest[i] != ']') i++;
        if (rest[i] == ']') break;
        size_t e = skipValue(rest, i);
        std::string entry = rest.substr(i, e - i);
        std::string id = jsonStr(entry, "tgId");
        std::string addr = jsonStr(entry, "address");
        if (!id.empty() && !addr.empty()) m[id] = addr;
        i = e;
    }
    return m;
}

std::string isoNow() {
    std::time_t t = std::time(nullptr);
    char b[32];
    std::strftime(b, sizeof b, "%Y-%m-%dT%H:%M:%SZ", std::gmtime(&t));
    return b;
}

} // namespace

int main(int argc, char** argv) {
    std::string offsetFile, registryPath, registryDirty;
    for (int i = 1; i + 1 < argc; i += 2) {
        std::string k = argv[i];
        if (k == "--offset-file") offsetFile = argv[i + 1];
        else if (k == "--registry") registryPath = argv[i + 1];
        else if (k == "--registry-dirty") registryDirty = argv[i + 1];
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
    if (!registryPath.empty()) registry = loadRegistry(registryPath);
    bool registryChanged = false;

    std::ostringstream body;
    body << "{\"offset\":" << (offset + 1) << ",\"timeout\":20,\"allowed_updates\":[\"message\",\"callback_query\"]}";
    std::string updates;
    try { updates = tgCall(token, "getUpdates", body.str()); }
    catch (const std::exception& e) { std::printf("getUpdates failed: %s\n", e.what()); return 0; }

    size_t u = 0, processed = 0;
    long maxId = offset;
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

        // app:* inline-keyboard callbacks (the original bot menu)
        if (chunk.find("\"callback_query\"") != std::string::npos) {
            std::string cbId = jsonStr(chunk, "callback_query_id");
            size_t dp, dn;
            std::string data;
            if (findValue(chunk, "data", dp, dn)) data = jsonTrim(chunk.substr(dp, dn));
            if (data.rfind("app:", 0) == 0) {
                answerCallback(token, cbId);
                try {
                    std::string screen = appScreen(data.substr(4), mesh, registry, chatId);
                    if (!screen.empty()) sendRawKeyboard(token, chatId, screen);
                } catch (...) { sendRawKeyboard(token, chatId, "Upstream source failed - try again shortly. The relay never substitutes stale data."); }
                processed++;
            }
            continue;
        }
        std::string text = jsonStr(chunk, "text");
        if (text.empty()) continue;
        if (text[0] != '/') continue;
        std::string cmd = text.substr(1);
        size_t sp = cmd.find_first_of(" @");
        std::string arg = (sp == std::string::npos) ? "" : cmd.substr(sp + 1);
        cmd = (sp == std::string::npos) ? cmd : cmd.substr(0, sp);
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
                        "/link G... /whoami /balance /history /prices /stats /bridge\n\n"
                        "One identity everywhere: link your address once and the same wallet works on rectangle.co.ke and here.";
                showMiniapp = true;
            } else if (cmd == "app" || cmd == "miniapp") {
                reply = "pUSD Wallet mini app:\n" + miniapp + "\n\nAlso on the menu button below.";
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
            } else if (cmd == "mywallet" || cmd == "buy" || cmd == "send" || cmd == "market" || cmd == "howitworks" || cmd == "about") {
                reply = appScreen(cmd == "mywallet" ? "wallet" : cmd, mesh, registry, chatId);
                try { sendRawKeyboard(token, chatId, reply); processed++; continue; } catch (...) {}
            } else {
                // unknown command: one gentle hint, then silence for non-commands
                reply = "That command is not one of mine yet - /menu lists everything I answer (it includes /mywallet, /buy, /send, /market, /history, /link, /bridge).";
                sendMessage(token, chatId, reply, false, miniapp);
                continue;
            }
        } catch (const std::exception& e) {
            reply = "Upstream source failed (" + std::string(e.what()) + "). The relay never substitutes stale or fabricated data - try again shortly.";
        }
        sendMessage(token, chatId, reply, showMiniapp, miniapp);
    }

    if (maxId > offset && !offsetFile.empty())
        writeFile(offsetFile, std::to_string(maxId));
    if (registryChanged && !registryDirty.empty()) {
        std::ostringstream j;
        j << "{\n  \"schema\": \"mesh.botregistry/v1\",\n  \"updatedAt\": \"" << isoNow()
          << "\",\n  \"note\": \"Telegram chat -> public Stellar address links created by /link. Public addresses only - the relay never touches secrets.\",\n  \"links\": [";
        bool first = true;
        for (auto& kv : registry) {
            if (!first) j << ",";
            j << "\n    {\"tgId\": \"" << kv.first << "\", \"address\": \"" << kv.second << "\"}";
            first = false;
        }
        j << "\n  ]\n}\n";
        writeFile(registryDirty, j.str());
    }

    std::printf("cycle done: offset=%ld, %d commands answered%s\n",
                maxId, (int)processed, registryChanged ? " - registry changed" : "");
    curl_global_cleanup();
    return 0;
}
