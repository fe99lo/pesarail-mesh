// stellar-set-domain — re-point an issuer account's HOME_DOMAIN with one
// signing operation. The missing piece between "publish stellar.toml" and
// "the network validates from it".
//
//   Horizon fetches https://<home_domain>/.well-known/stellar.toml (SEP-1),
//   and home_domain cannot contain a path — so the mesh publishes the anchor
//   file at the bare FQDN (fe99lo.github.io) and this tool signs the
//   SET_OPTIONS{homeDomain} transaction that points the issuer there.
//
// Zero third-party deps: XDR + strkey are hand-rolled below; ed25519 via
// OpenSSL EVP; HTTP via libcurl. C++17, ~350 lines, reviewable in one sitting
// (same discipline as gateway/c: the money-adjacent seam stays auditable).
//
// Usage:
//   ISSUER_SECRET=S... ./stellar-set-domain --network public
//       --account GBP6BIB...  --home-domain fe99lo.github.io          # sign+submit
//   ISSUER_SECRET=S... ./stellar-set-domain --network testnet
//       --account G...         --home-domain meshtest.example         # same, testnet
//   Add --dry-run to print the base64 envelope only (inspect in Stellar Lab).
//
// SECURITY: the secret is read from the ISSUER_SECRET environment variable
// only — never argv, never a file, never committed. It is wiped from memory
// on exit. Run locally, never on a shared host.

#include <cstdio>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>
#include <stdexcept>

#include <openssl/evp.h>
#include <openssl/sha.h>
#include <openssl/rand.h>
#include <curl/curl.h>

// ---------- XDR writer (big-endian) ----------
struct Xdr {
    std::vector<uint8_t> b;
    void u32(uint32_t v){ for (int i=3;i>=0;--i) b.push_back((v>> (8*i)) & 0xff); }
    void i32(int32_t v){ u32((uint32_t)v); }
    void u64(uint64_t v){ for (int i=7;i>=0;--i) b.push_back((v>> (8*i)) & 0xff); }
    void i64(int64_t v){ u64((uint64_t)v); }
    void opaque(const uint8_t* p, size_t n){ b.insert(b.end(), p, p+n); }
    void u256(const uint8_t p[32]){ opaque(p, 32); }
    void string32(const std::string& s){ u32((uint32_t)s.size()); opaque((const uint8_t*)s.data(), s.size()); pad(); }
    void pad(){ while (b.size() % 4) b.push_back(0); }
    void opt_absent(){ i32(0); }                 // XDR optional: discriminant 0 = absent
};

// ---------- strkey (base32 + CRC-16/XMODEM, low-endian CRC bytes) ----------
static const char* B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

static int b32val(char c){
    const char* p = strchr(B32, toupper((unsigned char)c));
    return p ? (int)(p - B32) : -1;
}
static uint16_t crc16_xmodem(const uint8_t* d, size_t n){
    uint16_t crc = 0x0000;
    for (size_t i = 0; i < n; ++i){
        crc ^= (uint16_t)d[i] << 8;
        for (int k = 0; k < 8; ++k)
            crc = (crc & 0x8000) ? (crc << 1) ^ 0x1021 : (crc << 1);
    }
    return crc;
}
static std::string strkey_encode(uint8_t version, const uint8_t* raw, size_t n){
    std::vector<uint8_t> buf; buf.push_back(version);
    buf.insert(buf.end(), raw, raw + n);
    uint16_t crc = crc16_xmodem(buf.data(), buf.size());
    buf.push_back(crc & 0xff); buf.push_back((crc >> 8) & 0xff);
    std::string out; uint32_t acc = 0; int bits = 0;
    for (uint8_t c : buf){ acc = (acc << 8) | c; bits += 8;
        while (bits >= 5){ out.push_back(B32[(acc >> (bits - 5)) & 31]); bits -= 5; } }
    if (bits) out.push_back(B32[(acc << (5 - bits)) & 31]);
    return out;
}
static std::vector<uint8_t> strkey_decode(const std::string& s, uint8_t expect){
    std::vector<uint8_t> out; uint32_t acc = 0; int bits = 0;
    for (char c : s){
        int v = b32val(c); if (v < 0) throw std::runtime_error("bad base32 char");
        acc = (acc << 5) | (uint32_t)v; bits += 5;
        while (bits >= 8){ out.push_back((acc >> (bits - 8)) & 0xff); bits -= 8; }
    }
    if (out.size() < 3 || out[0] != expect) throw std::runtime_error("strkey: wrong type/version");
    uint16_t want = (uint16_t)(out[out.size()-2] | (out[out.size()-1] << 8));
    if (crc16_xmodem(out.data(), out.size() - 2) != want)
        throw std::runtime_error("strkey: checksum mismatch (typo?)");
    out.resize(out.size() - 2);
    out.erase(out.begin());
    return out;
}

// ---------- ed25519 via OpenSSL ----------
static void ed25519_pubkey(const uint8_t seed[32], uint8_t out[32]){
    EVP_PKEY* k = EVP_PKEY_new_raw_private_key(EVP_PKEY_ED25519, nullptr, seed, 32);
    if (!k) throw std::runtime_error("EVP key init failed");
    size_t l = 32;
    int ok = EVP_PKEY_get_raw_public_key(k, out, &l);
    EVP_PKEY_free(k);
    if (!ok || l != 32) throw std::runtime_error("pubkey derive failed");
}
static void ed25519_sign(const uint8_t seed[32], const uint8_t* msg, size_t n, uint8_t out[64]){
    EVP_PKEY* k = EVP_PKEY_new_raw_private_key(EVP_PKEY_ED25519, nullptr, seed, 32);
    EVP_MD_CTX* ctx = EVP_MD_CTX_new();
    size_t l = 64;
    int ok = k && ctx && EVP_DigestSignInit(ctx, nullptr, nullptr, nullptr, k) == 1
             && EVP_DigestSign(ctx, out, &l, msg, n) == 1;
    if (ctx) EVP_MD_CTX_free(ctx);
    if (k) EVP_PKEY_free(k);
    if (!ok || l != 64) throw std::runtime_error("ed25519 sign failed");
}

// ---------- base64 ----------
static std::string b64(const std::vector<uint8_t>& v){
    static const char* T = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string o; int i = 0; uint8_t c[3] = {0,0,0};
    for (uint8_t x : v){ c[i++] = x; if (i == 3){
        o.push_back(T[c[0]>>2]); o.push_back(T[((c[0]&3)<<4)|(c[1]>>4)]);
        o.push_back(T[((c[1]&15)<<2)|(c[2]>>6)]); o.push_back(T[c[2]&63]); i=0; } }
    if (i == 1){ o.push_back(T[c[0]>>2]); o.push_back(T[(c[0]&3)<<4]); o.push_back('='); o.push_back('='); }
    if (i == 2){ o.push_back(T[c[0]>>2]); o.push_back(T[((c[0]&3)<<4)|(c[1]>>4)]); o.push_back(T[(c[1]&15)<<2]); o.push_back('='); }
    return o;
}

// ---------- HTTP (libcurl) ----------
static size_t wr(void* p, size_t sz, size_t nm, void* u){ ((std::string*)u)->append((char*)p, sz*nm); return sz*nm; }
static std::string http(const std::string& url, const std::string* postform){
    CURL* c = curl_easy_init(); std::string resp;
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, wr);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &resp);
    curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(c, CURLOPT_USERAGENT, "pesarail-stellar-set-domain/1.0");
    if (postform){
        curl_easy_setopt(c, CURLOPT_POSTFIELDS, postform->c_str());   // form body: blob=...
        curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, (long)postform->size());
    }
    curl_easy_setopt(c, CURLOPT_URL, url.c_str());
    char err[256] = {0}; curl_easy_setopt(c, CURLOPT_ERRORBUFFER, err);
    CURLcode rc = curl_easy_perform(c);
    long code = 0; curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
    curl_easy_cleanup(c);
    if (rc != CURLE_OK) throw std::runtime_error(std::string("http: ") + (err[0]?err:curl_easy_strerror(rc)));
    if (code >= 400) throw std::runtime_error("HTTP " + std::to_string(code) + " — " + resp.substr(0, 600));
    return resp;
}
static std::string jstr(const std::string& j, const std::string& key){
    std::string pat = "\"" + key + "\":";
    auto p = j.find(pat);
    if (p == std::string::npos) return "";
    p += pat.size();
    while (p < j.size() && (j[p] == ' ' || j[p] == '\t')) ++p;   // tolerate "key": "value"
    if (p >= j.size() || j[p] != '"') return "";
    ++p; std::string o;
    while (p < j.size() && j[p] != '"') o.push_back(j[p++]);
    return o;
}

// ---------- network params ----------
struct Net { std::string horizon, passphrase, label; };
static const Net NETS[] = {
    {"https://horizon.stellar.org",      "Public Global Stellar Network ; September 2015", "public"},
    {"https://horizon-testnet.stellar.org", "Test SDF Network ; September 2015",           "testnet"},
};

int main(int argc, char** argv){
    curl_global_init(CURL_GLOBAL_DEFAULT);
    std::string network = "public", account, domain, secretEnv;
    bool dry = false;
    int64_t fee = 1000;
    uint8_t seed[32] = {0};
    try{
        for (int i = 1; i < argc; ++i){
            std::string a = argv[i];
            auto next = [&]() -> std::string { if (i+1 >= argc) throw std::runtime_error(std::string("missing value for ") + a); return argv[++i]; };
            if (a == "--network") network = next();
            else if (a == "--account") account = next();
            else if (a == "--home-domain") domain = next();
            else if (a == "--fee") fee = atoll(next().c_str());
            else if (a == "--dry-run") dry = true;
            else if (a == "--gen"){                       // ops helper: throwaway keypair (testnet only!)
                uint8_t s[32]; if (!RAND_bytes(s, 32)) throw std::runtime_error("RAND_bytes failed");
                uint8_t p[32]; ed25519_pubkey(s, p);
                printf("S (secret, keep offline): %s\n", strkey_encode(144, s, 32).c_str());
                printf("G (fund at https://friendbot.stellar.org/?addr=G...): %s\n", strkey_encode(48, p, 32).c_str());
                memset(s, 0, 32);
                curl_global_cleanup();
                return 0;
            }
            else if (a == "--help" || a == "-h"){
                printf("usage: ISSUER_SECRET=S... %s --network public|testnet --account G... --home-domain NAME [--fee N] [--dry-run]\n       %s --gen  (new throwaway testnet keypair)\n", argv[0], argv[0]);
                return 0;
            } else throw std::runtime_error("unknown arg " + a);
        }
        const char* se = getenv("ISSUER_SECRET");
        if (!se || !*se) throw std::runtime_error("ISSUER_SECRET env var not set (S... seed)");
        if (domain.size() > 255) throw std::runtime_error("home domain too long");
        if (account.empty() || domain.empty()) throw std::runtime_error("--account and --home-domain are required");

        const Net* net = nullptr;
        for (auto& n : NETS) if (network == n.label) net = &n;
        if (!net) throw std::runtime_error("--network must be public|testnet");

        uint8_t seed[32];
        { auto s = strkey_decode(se, 144); memcpy(seed, s.data(), 32); }        // ed25519 secret seed
        uint8_t pub[32]; ed25519_pubkey(seed, pub);
        std::string signerG = strkey_encode(48, pub, 32);

        // sanity: the signing key must be the account's master (single-signer issuer today)
        if (account == signerG) printf("signer: %s (master key of the account) network: %s\n", signerG.c_str(), net->label.c_str());
        else printf("WARNING: signer %s != account %s — proceeds only if that signer is authorized (weights/thresholds)\n",
                    signerG.c_str(), account.c_str());

        // sequence = current + 1
        auto accJson = http(net->horizon + "/accounts/" + account, nullptr);
        std::string seqS = jstr(accJson, "sequence");
        if (seqS.empty()) throw std::runtime_error("no sequence in account JSON (account exists?)");
        int64_t seq = atoll(seqS.c_str()) + 1;

        time_t t0 = time(nullptr);
        uint64_t lo = (uint64_t)(t0 > 60 ? t0 - 60 : 0), hi = (uint64_t)t0 + 300;

        // ---- TransactionV1 ----
        uint8_t acct[32]; { auto a = strkey_decode(account, 48); memcpy(acct, a.data(), 32); }
        Xdr tx;
        tx.i32(0); tx.u256(acct);          // sourceAccount (muxed: KEY_TYPE_ED25519)
        tx.u32((uint32_t)fee);
        tx.i64(seq);
        tx.i32(1); tx.u64(lo); tx.u64(hi); // Preconditions: PRECOND_TIME
        tx.i32(0);                         // Memo: MEMO_NONE
        tx.u32(1);                         // operations<1>
        tx.opt_absent();                   //   op.sourceAccount absent
        tx.i32(5);                         //   SET_OPTIONS
        tx.opt_absent(); tx.opt_absent(); tx.opt_absent();   // inflationDest, clearFlags, setFlags
        tx.opt_absent(); tx.opt_absent(); tx.opt_absent(); tx.opt_absent(); // masterWeight, low/med/high thresholds
        tx.i32(1); tx.string32(domain);    //   homeDomain present
        tx.opt_absent();                   //   signer absent
        tx.i32(0);                         // TransactionExt v0 (void) — REQUIRED tail of the Transaction

        // ---- signature payload: SHA256(networkId || ENVELOPE_TYPE_TX(2) || tx) ----
        uint8_t netId[32];
        SHA256((const uint8_t*)net->passphrase.data(), net->passphrase.size(), netId);
        Xdr payload; payload.opaque(netId, 32); payload.i32(2); payload.opaque(tx.b.data(), tx.b.size());
        uint8_t phash[32]; SHA256(payload.b.data(), payload.b.size(), phash);
        uint8_t sig[64]; ed25519_sign(seed, phash, 32, sig);

        // ---- envelope ----
        Xdr env; env.i32(2); env.opaque(tx.b.data(), tx.b.size());
        env.u32(1);                        // signatures<1>
        env.opaque(pub + 28, 4);           // SignatureHint = opaque[4] (fixed): last 4 bytes of signer pubkey
        env.u32(64);                       // Signature = opaque<64> (VARIABLE): length prefix first
        env.opaque(sig, 64);

        std::string blob = b64(env.b);
        printf("tx: SET_OPTIONS{ homeDomain = \"%s\" } seq=%lld fee=%lld\n", domain.c_str(), (long long)seq, (long long)fee);

        if (dry){
            printf("DRY RUN — envelope base64:\n%s\n", blob.c_str());
            printf("inspect at https://www.stellar.org/laboratory/#txsign?value=%s (view in XDR viewer)\n", "");
        } else {
            printf("submitting to %s ...\n", net->horizon.c_str());
            CURL* eh = curl_easy_init();
            char* esc = curl_easy_escape(eh, blob.c_str(), (int)blob.size());
            std::string escs = esc ? esc : ""; curl_free(esc);
            curl_easy_cleanup(eh);
            std::string form = "tx=" + escs;   // Horizon 30 form field: tx (was "blob" in older Horizon)
            std::string resp = http(net->horizon + "/transactions", &form);
            std::string hash = jstr(resp, "hash"), ledger = jstr(resp, "ledger");
            printf("SUCCESS hash=%s ledger=%s\n", hash.c_str(), ledger.c_str());

            // verify what the network now sees
            std::string after = http(net->horizon + "/accounts/" + account, nullptr);
            std::string hd = jstr(after, "home_domain");
            printf("network check: home_domain = %s\n", hd.empty() ? "(none!)" : hd.c_str());
            if (hd != domain) printf("WARNING: network reports a different home_domain than requested\n");
        }
        memset(seed, 0, 32); memset(sig, 0, 64);        // wipe
        curl_global_cleanup();
        return 0;
    } catch (const std::exception& e){
        fprintf(stderr, "ERROR: %s\n", e.what());
        memset(seed, 0, 32);
        curl_global_cleanup();
        return 1;
    }
}
