// mesh-relay-lib.h — the pure, unit-testable core of the Telegram relay node.
//
// Extracted from mesh-relay.cpp so the specialized testers can hit every
// primitive without network access. Nothing here performs I/O: HTTP lives in
// mesh-relay.cpp; this header is JSON parsing, strkey validation, command
// parsing, the PESA price oracle math (finance-reviewed), and text builders.
//
// The PESA pricing spec (crypto/finance reviewed, 2026-12):
//   price basis = median of recent EXECUTED trades only — never a resting
//   wall offer, never FDV. Dust filters: price >= 0.01 XLM/PESA, proceeds
//   >= 0.1 XLM, relative band [0.5x, 2.0x] around the reference median.
//   Staleness ladder: <=24h LIVE, <=72h STALE, <=7d INDICATIVE, else NO_DATA.

#pragma once

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <map>
#include <sstream>
#include <string>
#include <vector>

namespace meshrelay {

// ---------- minimal JSON helpers (shape-scoped, zero dependencies) ----------

inline size_t skipValue(const std::string& s, size_t i) {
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

inline bool findValue(const std::string& s, const std::string& key, size_t& start, size_t& len) {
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

inline std::string jsonTrim(const std::string& v) {
    size_t a = v.find_first_not_of(" \t\r\n");
    size_t b = v.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : v.substr(a, b - a + 1);
}

inline std::string jsonStr(const std::string& s, const std::string& key, const std::string& dflt = "") {
    size_t p, n;
    if (!findValue(s, key, p, n)) return dflt;
    std::string v = s.substr(p, n);
    if (!v.empty() && v.front() == '"') {
        v = v.substr(1, v.size() - (v.back() == '"' ? 2 : 1));
        std::string out; out.reserve(v.size());
        for (size_t i = 0; i < v.size(); i++) {
            if (v[i] == '\\' && i + 1 < v.size()) {
                i++;
                char c = v[i];
                if (c == 'n') out += '\n';
                else if (c == 'r') out += '\r';
                else if (c == 't') out += '\t';
                else if (c == '"') out += '"';
                else if (c == '\\') out += '\\';
                else if (c == '/') out += '/';
                else if (c == 'u') {
                    // \uXXXX → UTF-8; surrogate pairs (\uD83D\uDCBC) combine
                    auto hex4 = [&](size_t at) -> unsigned {
                        unsigned cp = 0;
                        for (int k = 0; k < 4 && at + k < v.size(); k++) {
                            char h = v[at + k];
                            cp <<= 4;
                            if (h >= '0' && h <= '9') cp |= unsigned(h - '0');
                            else if (h >= 'a' && h <= 'f') cp |= unsigned(h - 'a' + 10);
                            else if (h >= 'A' && h <= 'F') cp |= unsigned(h - 'A' + 10);
                            else return 0xFFFFF; // invalid marker
                        }
                        return cp;
                    };
                    unsigned cp = (i + 4 < v.size()) ? hex4(i + 1) : 0xFFFFF;
                    i += 4;
                    if (cp >= 0xD800 && cp <= 0xDBFF && i + 6 < v.size()
                        && v[i + 1] == '\\' && v[i + 2] == 'u') {
                        unsigned lo = hex4(i + 3);
                        if (lo >= 0xDC00 && lo <= 0xDFFF) {
                            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            i += 6;
                        }
                    }
                    if (cp < 0x80) out += char(cp);
                    else if (cp < 0x800) {
                        out += char(0xC0 | (cp >> 6));
                        out += char(0x80 | (cp & 0x3F));
                    } else if (cp < 0x10000) {
                        out += char(0xE0 | (cp >> 12));
                        out += char(0x80 | ((cp >> 6) & 0x3F));
                        out += char(0x80 | (cp & 0x3F));
                    } else {
                        out += char(0xF0 | (cp >> 18));
                        out += char(0x80 | ((cp >> 12) & 0x3F));
                        out += char(0x80 | ((cp >> 6) & 0x3F));
                        out += char(0x80 | (cp & 0x3F));
                    }
                }
                else out += c;
            } else out += v[i];
        }
        return out;
    }
    return v;
}

inline double jsonNum(const std::string& s, const std::string& key, double dflt = 0) {
    size_t p, n;
    if (!findValue(s, key, p, n)) return dflt;
    try { return std::stod(jsonTrim(s.substr(p, n))); } catch (...) { return dflt; }
}

inline std::string jsonNumStr(const std::string& s, const std::string& key, const std::string& dflt = "") {
    size_t p, n;
    if (!findValue(s, key, p, n)) return dflt;
    std::string v = jsonTrim(s.substr(p, n));
    if (!v.empty() && v.front() == '"') return jsonStr(s, key, dflt);
    return v;
}

// First object of the array that follows `arrayKey`.
inline std::string firstArrayObject(const std::string& s, const std::string& arrayKey) {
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

// Iterate objects of the array following `arrayKey`, calling fn per object.
// fn returns false to stop.
template <typename Fn>
inline void forEachArrayObject(const std::string& s, const std::string& arrayKey, Fn fn) {
    std::string pat = "\"" + arrayKey + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return;
    size_t a = s.find('[', p);
    if (a == std::string::npos) return;
    size_t i = a + 1;
    while (i < s.size() && s[i] != '{' && s[i] != ']') i++;
    while (i < s.size() && s[i] != ']') {
        size_t e = skipValue(s, i);
        std::string obj = s.substr(i, e - i);
        if (!fn(obj)) return;
        i = e;
        while (i < s.size() && s[i] != '{' && s[i] != ']') i++;
    }
}

inline std::string jsonEscape(const std::string& s) {
    std::string o; o.reserve(s.size() + 16);
    for (char ch : s) {
        switch (ch) {
            case '\\': o += "\\\\"; break;
            case '"':  o += "\\\""; break;
            case '\n': o += "\\n";  break;
            case '\r': o += "\\r";  break;
            case '\t': o += "\\t";  break;
            default:   o += ch;     // raw UTF-8 bytes pass through untouched
        }
    }
    return o;
}

// ---------- Stellar strkey validation (CRC16-XModem, zero deps) ----------

inline bool validStrkeyG(const std::string& s) {
    static const char* B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    if (s.size() != 56 || s[0] != 'G') return false;
    unsigned acc = 0; int bits = 0;
    std::vector<unsigned char> raw; raw.reserve(35);
    for (char ch : s) {
        const char* p = std::strchr(B32, ch);
        if (!p || ch == '\0') return false;
        acc = (acc << 5) | (unsigned)(p - B32); bits += 5;
        if (bits >= 8) { bits -= 8; raw.push_back((acc >> bits) & 0xFF); }
    }
    if (raw.size() != 35) return false;
    if (raw[0] != (6 << 3)) return false; // version byte: ed25519 public key
    unsigned crc = 0;
    for (int i = 0; i < 33; i++) {
        crc ^= (unsigned)raw[i] << 8;
        for (int b = 0; b < 8; b++)
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    unsigned want = ((unsigned)raw[34] << 8) | raw[33]; // little-endian CRC
    return crc == want;
}

// ---------- formatters ----------

inline std::string fmt2(double v) { char b[64]; std::snprintf(b, sizeof b, "%.2f", v); return b; }
inline std::string fmt4(double v) { char b[64]; std::snprintf(b, sizeof b, "%.4f", v); return b; }
inline std::string fmt6(double v) { char b[64]; std::snprintf(b, sizeof b, "%.6f", v); return b; }

// ---------- command parsing ----------

struct Command {
    std::string cmd; // lowercase, no slash, no @bot suffix
    std::string arg; // everything after the first space (bot-mention stripped)
    bool isCommand;
};

inline Command parseCommand(const std::string& text) {
    Command c; c.isCommand = false;
    if (text.empty() || text[0] != '/') return c;
    std::string body = text.substr(1);
    size_t sp = body.find_first_of(" \n");
    std::string head = (sp == std::string::npos) ? body : body.substr(0, sp);
    c.arg = (sp == std::string::npos) ? "" : body.substr(sp + 1);
    size_t at = head.find('@');
    if (at != std::string::npos) head = head.substr(0, at); // /start@PesaRailBot → start
    for (auto& ch : head) {
        if (ch >= 'A' && ch <= 'Z') ch = char(ch - 'A' + 'a');
    }
    c.cmd = head;
    c.isCommand = !head.empty();
    return c;
}

// ---------- PESA price oracle (finance-reviewed spec) ----------

struct TradePx {
    double px;       // XLM per PESA (n/d of the trade record)
    double proceeds; // counter amount in XLM
    double ageSec;   // seconds since the trade closed
};

struct PriceConfidence {
    double px;        // best estimate, XLM per PESA; 0 = none
    double ageSec;    // age of the newest clean trade
    int clean;        // number of clean trades used
    const char* tag;  // LIVE / STALE / INDICATIVE / NO_DATA
};

struct OracleLimits {
    double minPx = 0.01;        // reject price < 0.01 XLM/PESA (kills 1e-7 dust)
    double minProceedsXlm = 0.1; // reject counter_amount < 0.1 XLM
    double bandLow = 0.5;       // relative band around reference median
    double bandHigh = 2.0;
    double liveAgeSec = 24.0 * 3600;
    double staleAgeSec = 72.0 * 3600;
    double indicativeAgeSec = 7.0 * 24 * 3600;
};

inline double medianOf(std::vector<double> v) {
    if (v.empty()) return 0;
    std::sort(v.begin(), v.end());
    size_t n = v.size();
    return (n % 2 == 1) ? v[n / 2] : (v[n / 2 - 1] + v[n / 2]) / 2.0;
}

// Horizon bid-side price (selling=native, buying=PESA) is PESA-per-XLM and
// MUST be inverted to XLM-per-PESA. Guarded: raw <= 0 → 0.
inline double bidToXlmPerPesa(double raw) {
    return raw > 0 ? 1.0 / raw : 0;
}

// Filter + estimate. Trades come newest-first (Horizon order=desc).
inline PriceConfidence pesaPriceFromTrades(const std::vector<TradePx>& trades,
                                           const OracleLimits& lim = OracleLimits()) {
    // pass 1: hard dust filters (price floor + proceeds floor)
    std::vector<TradePx> pass1;
    for (const auto& t : trades) {
        if (!(t.px >= lim.minPx)) continue;
        if (!(t.proceeds >= lim.minProceedsXlm)) continue;
        pass1.push_back(t);
    }
    if (pass1.empty()) return {0, 0, 0, "NO_DATA"};
    // pass 2: relative band around the reference median (last 20 accepted)
    double ref = 0;
    {
        std::vector<double> r;
        for (size_t i = 0; i < pass1.size() && i < 20; i++) r.push_back(pass1[i].px);
        ref = medianOf(r);
    }
    std::vector<TradePx> clean;
    for (const auto& t : pass1) {
        if (ref > 0 && (t.px < ref * lim.bandLow || t.px > ref * lim.bandHigh)) continue;
        clean.push_back(t);
    }
    if (clean.empty()) return {0, 0, 0, "NO_DATA"};
    // estimate: median of the newest 10 clean trades (n25 window fallback is
    // implicit — clean[] already holds everything the fetch returned)
    std::vector<double> top;
    for (size_t i = 0; i < clean.size() && i < 10; i++) top.push_back(clean[i].px);
    double px = medianOf(top);
    double age = clean.front().ageSec;
    const char* tag = "INDICATIVE";
    if (age <= lim.liveAgeSec) tag = "LIVE";
    else if (age <= lim.staleAgeSec) tag = "STALE";
    else if (age > lim.indicativeAgeSec) tag = "NO_DATA";
    if (std::strcmp(tag, "NO_DATA") == 0) return {px, age, (int)clean.size(), tag};
    return {px, age, (int)clean.size(), tag};
}

// Reconcile a trades-based estimate with the live wall ask.
// - LIVE/STALE/INDICATIVE prices stand (trades are the basis).
// - NO_DATA (stale >7d or no trades) with a live ask corroborated by the
//   clean-trade median within 3% → the ask prices, tagged WALL_LIVE: real
//   market data on both sides of the check, never FDV, never a naked offer.
inline PriceConfidence reconcileWithWall(PriceConfidence oc, double wallAsk) {
    if (oc.px > 0 && std::strcmp(oc.tag, "NO_DATA") == 0 && wallAsk > 0) {
        if (std::fabs(wallAsk - oc.px) / oc.px <= 0.03) {
            oc.px = wallAsk;
            oc.tag = "WALL_LIVE";
        }
    }
    return oc;
}

// ---------- balance USD lines ----------

// " ≈ $x.xx" suffix for a balance row; empty when no basis exists.
inline std::string usdSuffix(const std::string& code, double amount, double xlmUsd, double pesaXlm) {
    double usd = 0;
    if (code == "XLM") usd = amount * xlmUsd;
    else if (code == "PESA") usd = (pesaXlm > 0) ? amount * pesaXlm * xlmUsd : 0;
    else if (code == "PUSD" || code == "USDC" || code == "USDT" || code == "USDT0") usd = amount;
    if (usd <= 0) return "";
    return " (≈ $" + fmt2(usd) + ")";
}

// ---------- registry (git as the distributed database) ----------

inline std::map<std::string, std::string> loadRegistry(const std::string& body) {
    std::map<std::string, std::string> m;
    if (body.empty()) return m;
    forEachArrayObject(body, "links", [&](const std::string& entry) {
        std::string id = jsonStr(entry, "tgId");
        std::string addr = jsonStr(entry, "address");
        if (!id.empty() && !addr.empty()) m[id] = addr;
        return true;
    });
    return m;
}

inline std::string registryToJson(const std::map<std::string, std::string>& reg, const std::string& updatedAtIso) {
    std::ostringstream j;
    j << "{\n  \"schema\": \"mesh.botregistry/v1\",\n  \"updatedAt\": \"" << updatedAtIso
      << "\",\n  \"note\": \"Telegram chat -> public Stellar address links created by /link. Public addresses only - the relay never touches secrets. Committed by the mesh-relay node ONLY when someone links an address (git as the distributed database).\",\n  \"links\": [";
    bool first = true;
    for (auto& kv : reg) {
        if (!first) j << ",";
        j << "\n    {\"tgId\": \"" << kv.first << "\", \"address\": \"" << kv.second << "\"}";
        first = false;
    }
    j << "\n  ]\n}\n";
    return j.str();
}

inline std::string isoNow(std::time_t t) {
    char b[32];
    std::strftime(b, sizeof b, "%Y-%m-%dT%H:%M:%SZ", std::gmtime(&t));
    return b;
}

} // namespace meshrelay
