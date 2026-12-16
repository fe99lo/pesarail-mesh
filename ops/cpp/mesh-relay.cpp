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
    body << "{\"offset\":" << (offset + 1) << ",\"timeout\":20,\"allowed_updates\":[\"message\"]}";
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
        std::string text = jsonStr(chunk, "text");
        if (chatId == 0 || text.empty()) continue;
        if (text[0] != '/') continue;
        std::string cmd = text.substr(1);
        size_t sp = cmd.find_first_of(" @");
        std::string arg = (sp == std::string::npos) ? "" : cmd.substr(sp + 1);
        cmd = (sp == std::string::npos) ? cmd : cmd.substr(0, sp);
        processed++;

        std::string reply;
        bool showMiniapp = false;
        try {
            if (cmd == "start" || cmd == "help") {
                reply = "PesaRail relay node (mesh leg) - Rectangle pUSD\n\n"
                        "/app - open the pUSD Wallet mini app\n"
                        "/prices - live XLM/BTC/USDC/USDT/pUSD rates\n"
                        "/stats - pUSD supply + reserve attestation\n"
                        "/link G... - link your Stellar address (one time)\n"
                        "/whoami - the address linked to this chat\n"
                        "/balance - your linked balances (Horizon, live)\n"
                        "/history - your latest on-chain activity\n"
                        "/bridge - TON bridge status\n\n"
                        "One identity everywhere: link your address here once and the same wallet works in the web app and the mini app."
                        " This node runs on the open mesh - every answer reads public ledgers and public snapshots, no company server involved.";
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
            } else {
                continue; // unknown command: stay silent, no spam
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
