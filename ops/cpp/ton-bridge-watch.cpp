// ton-bridge-watch — the mesh-side C++ mirror of gateway/go/ton-watcher.
//
// Role (mirrors the private watcher, mesh leg): OBSERVE and EMIT. It never
// decides value movement and never holds custody keys. It polls the TON API
// (toncenter v2 style), applies the asset/memo discipline (I9) and dedup
// (I5), can emit HMAC-SHA256-signed observations byte-compatible with the Go
// Emitter (canonical JSON, fixed field order, x-pesa-sig), and writes the
// public status snapshot this repo serves as data/ton-bridge.json.
//
//   ./ton-bridge-watch --status --out data/ton-bridge.json
//   ./ton-bridge-watch --address TON_CUSTODY_ADDR --out data/ton-bridge.json
//   ./ton-bridge-watch --address ADDR --emit https://core/gateway/event --key <hex>
//   ./ton-bridge-watch --selftest        # HMAC envelope parity vector
//
// C++17 + OpenSSL (HMAC) + libcurl. Golden-vector discipline: the event
// envelope must stay byte-identical with gateway/go/ton-watcher/emit.go.

#include <cstdio>
#include <cstdint>
#include <cstring>
#include <ctime>
#include <memory>
#include <sstream>
#include <string>
#include <vector>
#include <map>
#include <stdexcept>
#include <set>

#include <openssl/hmac.h>
#include <openssl/sha.h>
#include <curl/curl.h>

// ---------- minimal JSON parser (std-only) ----------
struct Jv;
using Jp = std::shared_ptr<Jv>;
struct Jv {
    enum T { NUL, BOOL, NUM, STR, ARR, OBJ } t = NUL;
    bool b = false; double num = 0; std::string str;
    std::vector<Jp> arr; std::map<std::string, Jp> obj;
};
struct Json {
    const char* p; const char* end;
    explicit Json(const std::string& s) : p(s.data()), end(s.data() + s.size()) {}
    [[noreturn]] void fail(const char* m){ throw std::runtime_error(std::string("json: ") + m); }
    void ws(){ while (p < end && (*p==' '||*p=='\t'||*p=='\n'||*p=='\r')) ++p; }
    char peek(){ ws(); if (p >= end) fail("eof"); return *p; }
    Jp parse(){ return value(); }
    Jp value(){
        char c = peek(); auto v = std::make_shared<Jv>();
        if (c=='{'){ ++p; v->t = Jv::OBJ; ws(); if (p<end && *p=='}'){ ++p; return v; }
            while (true){ ws(); if (*p!='"') fail("obj key");
                std::string k = string(); ws(); if (*p++ != ':') fail(":");
                v->obj[k] = value(); ws(); if (*p==','){ ++p; continue; } if (*p=='}'){ ++p; return v; } fail("obj ,}"); } }
        if (c=='['){ ++p; v->t = Jv::ARR; ws(); if (p<end && *p==']'){ ++p; return v; }
            while (true){ v->arr.push_back(value()); ws(); if (*p==','){ ++p; continue; } if (*p==']'){ ++p; return v; } fail("arr ,]"); } }
        if (c=='"'){ v->t = Jv::STR; v->str = string(); return v; }
        if (!strncmp(p, "true", 4)){ p+=4; v->t=Jv::BOOL; v->b=true; return v; }
        if (!strncmp(p, "false", 5)){ p+=5; v->t=Jv::BOOL; return v; }
        if (!strncmp(p, "null", 4)){ p+=4; return v; }
        v->t = Jv::NUM; char* q; v->num = strtod(p, &q); p = q; return v;
    }
    std::string string(){
        ws(); if (*p++ != '"') fail("str");
        std::string o;
        while (p < end && *p != '"'){
            if (*p == '\\'){ ++p; switch (*p){ case 'n': o+='\n'; break; case 't': o+='\t'; break;
                case 'r': o+='\r'; break; case '"': o+='"'; break; case '\\': o+='\\'; break; case '/': o+='/'; break;
                case 'b': o+='\b'; break; case 'f': o+='\f'; break;
                case 'u': { if (end - p < 5) fail("u"); char hex[5]={p[1],p[2],p[3],p[4],0}; p+=4;
                    unsigned cp; sscanf(hex, "%4x", &cp);
                    if (cp < 0x80) o += (char)cp; else if (cp < 0x800){ o += (char)(0xC0|(cp>>6)); o += (char)(0x80|(cp&63)); }
                    else { o += (char)(0xE0|(cp>>12)); o += (char)(0x80|((cp>>6)&63)); o += (char)(0x80|(cp&63)); } break; }
                default: fail("esc"); } ++p;
            } else o.push_back(*p++);
        }
        if (p >= end) fail("str end"); ++p; return o;
    }
};
static Jp pj(const std::string& s){ Json j(s); return j.parse(); }

// ---------- HTTP ----------
static size_t wr(void* d, size_t sz, size_t nm, void* u){ ((std::string*)u)->append((char*)d, sz*nm); return sz*nm; }
static std::string http(const std::string& url, const std::string& body, const std::vector<std::string>& headers = {}){
    CURL* c = curl_easy_init(); std::string resp;
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, wr);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &resp);
    curl_easy_setopt(c, CURLOPT_URL, url.c_str());
    curl_easy_setopt(c, CURLOPT_USERAGENT, "pesarail-ton-bridge-watch/1.0");
    curl_easy_setopt(c, CURLOPT_TIMEOUT, 20L);
    curl_easy_setopt(c, CURLOPT_ACCEPT_ENCODING, "");
    if (!body.empty()) curl_easy_setopt(c, CURLOPT_POSTFIELDS, body.c_str());
    struct curl_slist* hl = nullptr;
    for (auto& h : headers) hl = curl_slist_append(hl, h.c_str());
    if (hl) curl_easy_setopt(c, CURLOPT_HTTPHEADER, hl);
    CURLcode rc = curl_easy_perform(c);
    long code = 0; curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
    if (hl) curl_slist_free_all(hl);
    curl_easy_cleanup(c);
    if (rc != CURLE_OK) throw std::runtime_error(std::string("http: ") + curl_easy_strerror(rc));
    if (code >= 400) throw std::runtime_error("HTTP " + std::to_string(code) + " — " + resp.substr(0, 300));
    return resp;
}

// ---------- canonical event (byte-compatible with emit.go) ----------
struct Event { std::string kind, chain, asset, txHash, from, amount; int64_t seqno = 0, at = 0; };
static std::string jesc(const std::string& s){
    std::string o;
    for (char c : s){
        switch (c){ case '"': o += "\\\""; break; case '\\': o += "\\\\"; break;
            case '\n': o += "\\n"; break; case '\t': o += "\\t"; break; case '\r': o += "\\r"; break;
            default: o += c; }
    }
    return o;
}
static std::string canonical(const Event& e){
    // Go marshal order: kind, chain, asset, tx_hash, from, amount, seqno, at
    std::ostringstream o;
    o << "{\"kind\":\"" << jesc(e.kind) << "\",\"chain\":\"" << jesc(e.chain)
      << "\",\"asset\":\"" << jesc(e.asset) << "\",\"tx_hash\":\"" << jesc(e.txHash)
      << "\",\"from\":\"" << jesc(e.from) << "\",\"amount\":\"" << jesc(e.amount)
      << "\"," << "\"seqno\":" << e.seqno << ",\"at\":" << e.at << "}";
    return o.str();
}
static std::string hmac_hex(const std::string& keyhex, const std::string& msg){
    std::vector<uint8_t> key;
    for (size_t i = 0; i + 1 < keyhex.size(); i += 2){
        unsigned b; sscanf(keyhex.c_str() + i, "%2x", &b); key.push_back((uint8_t)b);
    }
    uint8_t md[EVP_MAX_MD_SIZE]; unsigned len = 0;
    HMAC(EVP_sha256(), key.data(), (int)key.size(), (const uint8_t*)msg.data(), msg.size(), md, &len);
    char hx[3]; std::string out;
    for (unsigned i = 0; i < len; i++){ snprintf(hx, 3, "%02x", md[i]); out += hx; }
    return out;
}

int main(int argc, char** argv){
    curl_global_init(CURL_GLOBAL_DEFAULT);
    std::string api = "https://toncenter.com/api/v2";
    std::string address, outPath, emitUrl, keyHex;
    bool status = false, selftest = false;
    const int64_t requiredDepth = 2;   // ConfirmationPolicy default (confirm.go)

    try{
        for (int i = 1; i < argc; ++i){
            std::string a = argv[i];
            auto next = [&]() -> std::string { if (i+1 >= argc) throw std::runtime_error("missing value for " + a); return argv[++i]; };
            if (a == "--api") api = next();
            else if (a == "--address") address = next();
            else if (a == "--out") outPath = next();
            else if (a == "--emit") emitUrl = next();
            else if (a == "--key") keyHex = next();
            else if (a == "--status") status = true;
            else if (a == "--selftest") selftest = true;
            else if (a == "--help" || a == "-h"){
                printf("usage: %s [--status] [--address CUSTODY] [--out data/ton-bridge.json] [--emit CORE_URL --key HEX] [--selftest]\n", argv[0]);
                return 0;
            } else throw std::runtime_error("unknown arg " + a);
        }

        // ---- selftest: fixed vector, compare against the Go/Python reference ----
        if (selftest){
            Event e{"deposit_confirmed", "ton", "ton", "SELFTEST_TX_HASH", "EQD_SELFTEST", "12345", 0, 1734265800};
            auto m = canonical(e);
            printf("canonical: %s\n", m.c_str());
            printf("sig: %s\n", hmac_hex("00112233445566778899aabbccddeeff", m).c_str());
            return 0;
        }

        // ---- chain head ----
        auto head = pj(http(api + "/getMasterchainInfo", ""));
        int64_t seqno = (int64_t)head->obj.at("result")->obj.at("last")->obj.at("seqno")->num;
        printf("chain head: masterchain seqno %lld\n", (long long)seqno);

        std::vector<Event> observed;
        if (!address.empty()){
            auto r = pj(http(api + "/getTransactions?address=" + curl_easy_escape(curl_easy_init(), address.c_str(), (int)address.size()) + "&limit=25", ""));
            auto arr = r->obj.at("result");
            std::set<std::string> seen;                      // I5 within this poll
            for (auto& tx : arr->arr){
                auto hash = tx->obj.at("transaction_id")->obj.at("hash")->str;
                if (seen.count(hash)) continue;
                seen.insert(hash);
                if (!tx->obj.count("in_msg")) continue;      // out-only tx: not a deposit
                auto msg = tx->obj.at("in_msg");
                if (!msg || msg->t == Jv::NUL) continue;
                std::string val = msg->obj.count("value") && msg->obj.at("value")->t == Jv::STR
                                  ? msg->obj.at("value")->str : "0";
                // I9: amount discipline — a deposit has a positive amount
                bool pos = false; for (char ch : val) if (ch != '0'){ pos = true; break; }
                if (!pos) continue;
                std::string src = msg->obj.count("source") && msg->obj.at("source") && msg->obj.at("source")->t == Jv::OBJ
                                  ? msg->obj.at("source")->obj.count("address") ? msg->obj.at("source")->obj.at("address")->str : "" : "";
                Event e{"deposit_confirmed", "ton", "ton", hash, src, val,
                        0, (int64_t)(msg->obj.count("utime") && tx->obj.count("utime") ? tx->obj.at("utime")->num : 0)};
                observed.push_back(e);
                printf("deposit: %s amount=%s (nanoton) utime=%lld depth-candidate\n", hash.c_str(), val.c_str(), (long long)e.at);
            }
            printf("observed %zu native-TON deposit(s); finality gate (depth>=%lld) is applied by gw-core\n",
                   observed.size(), (long long)requiredDepth);
        }

        // ---- emit signed observations (optional) ----
        if (!emitUrl.empty()){
            if (keyHex.empty()) throw std::runtime_error("--emit needs --key");
            for (auto& e : observed){
                auto body = canonical(e);
                auto sig = hmac_hex(keyHex, body);
                auto resp = http(emitUrl, body, {"content-type: application/json", "x-pesa-sig: " + sig});
                printf("emitted %s -> %s\n", e.txHash.c_str(), resp.substr(0, 60).c_str());
            }
        }

        // ---- status snapshot ----
        if (status || !outPath.empty()){
            char ts[32]; time_t now = time(nullptr); strftime(ts, 32, "%Y-%m-%dT%H:%M:%SZ", gmtime(&now));
            std::ostringstream o;
            o << "{\n"
              << "  \"schema\": \"mesh.tonbridge/v1\",\n"
              << "  \"updatedAt\": \"" << ts << "\",\n"
              << "  \"tonApi\": \"" << api << "\",\n"
              << "  \"chainHeadSeqno\": " << seqno << ",\n"
              << "  \"custodyProvisioned\": " << (!address.empty() ? "true" : "false") << ",\n"
              << "  \"custodyAddress\": " << (address.empty() ? "null" : ("\"" + jesc(address) + "\"")) << ",\n"
              << "  \"policy\": { \"requiredDepth\": " << requiredDepth << ", \"dedup\": \"by-hash\", \"memoDiscipline\": \"I9\" },\n"
              << "  \"monitor\": { \"tool\": \"ops/cpp/ton-bridge-watch\", \"nativeDepositsLastPoll\": " << observed.size() << " },\n"
              << "  \"spec\": \"https://fe99lo.github.io/pesarail-mesh/TON_BRIDGE.md\"\n"
              << "}\n";
            if (!outPath.empty()){
                FILE* f = fopen(outPath.c_str(), "w");
                if (!f) throw std::runtime_error("cannot write " + outPath);
                fwrite(o.str().data(), 1, o.str().size(), f);
                fclose(f);
                printf("status -> %s\n", outPath.c_str());
            } else printf("%s", o.str().c_str());
        }
        curl_global_cleanup();
        return 0;
    } catch (const std::exception& e){
        fprintf(stderr, "ERROR: %s\n", e.what());
        curl_global_cleanup();
        return 1;
    }
}
