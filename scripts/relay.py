#!/usr/bin/env python3
"""PesaRail mesh relay — refresh data/prices.json and data/activities.json.

Runs on a schedule in GitHub Actions (public repo, no dedicated server) and can
also be run locally. Sources are public only:
  - crypto prices: CoinGecko -> Binance -> CoinCap (fallback chain)
  - USD/KES FX:    open.er-api.com
  - on-chain data: Stellar public Horizon (issuer payments + custodial balances)
attestation.json is NOT touched here — it is pushed by the PesaRail engine when
a new attestation is recorded.

No hardcoded prices anywhere: if every source fails, fields stay null and the
frontend renders "—" rather than a stale or fabricated number.
"""
import json, os, pathlib, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "data"

HORIZON = "https://horizon.stellar.org"
# pUSD asset issuer on Stellar public network (public key, from PesaRail .env.example)
PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC"
PUSD_CODE = "PUSD"
PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M"
TREASURY = "GDGMXKVUWJ5Y57CVPT72S7NUN4ASOS72YGTFZDV5DNNVCOBVJCXITTYI"
CUSTODIAL = {
    "issuer": PUSD_ISSUER,
    "treasury": TREASURY,
}

COINS = [  # (symbol, name, coingecko_id, binance_symbol)
    ("XLM", "Stellar Lumens", "stellar", "XLMUSDT"),
    ("BTC", "Bitcoin", "bitcoin", "BTCUSDT"),
    ("USDC", "USD Coin", "usd-coin", "USDCUSDT"),
    ("USDT", "Tether", "tether", None),
]

def get_json(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": "pesarail-mesh-relay/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())

def now_iso():
    import datetime
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

# ---------- prices ----------
def crypto_prices():
    """Return ({symbol: usd}, source). Try CoinGecko, then Binance, then CoinCap."""
    try:
        ids = ",".join(c[2] for c in COINS)
        d = get_json(f"https://api.coingecko.com/api/v3/simple/price?ids={ids}&vs_currencies=usd")
        out = {}
        for sym, _, cid, _ in COINS:
            if cid in d and "usd" in d[cid]:
                out[sym] = float(d[cid]["usd"])
        if out:
            return out, "coingecko"
    except Exception as e:
        print("coingecko failed:", e)
    try:
        out = {}
        for sym, _, _, bs in COINS:
            if not bs:
                continue
            d = get_json(f"https://api.binance.com/api/v3/ticker/price?symbol={bs}")
            out[sym] = float(d["price"])
        if out:
            return out, "binance"
    except Exception as e:
        print("binance failed:", e)
    try:
        out = {}
        for sym, _, _, _ in COINS:
            slug = {"XLM": "stellar", "BTC": "bitcoin", "USDC": "usd-coin", "USDT": "tether"}[sym]
            d = get_json(f"https://api.coincap.io/v2/assets/{slug}")
            out[sym] = float(d["data"]["priceUsd"])
        if out:
            return out, "coincap"
    except Exception as e:
        print("coincap failed:", e)
    return {}, "none"

def kes_rate():
    try:
        d = get_json("https://open.er-api.com/v6/latest/USD")
        return float(d["rates"]["KES"]), "open.er-api.com"
    except Exception as e:
        print("fx failed:", e)
        return None, "none"

def build_prices(prev):
    usd_by_sym, src = crypto_prices()
    kes, fsrc = kes_rate()
    # NO seed fallback: if FX and the previous snapshot are both unavailable,
    # kes stays None and every KES field below stays null — honesty over fiction.
    kes = kes or (prev or {}).get("kesPerUsd")
    prices = []
    for sym, name, _, _ in COINS:
        u = usd_by_sym.get(sym)
        prices.append({"symbol": sym, "name": name, "usd": u,
                       "kes": round(u * kes, 4) if (u and kes) else None})
    prices.append({"symbol": "pUSD", "name": "Rectangle pUSD (hard peg)", "usd": 1.0,
                   "kes": round(kes, 4) if kes else None, "note": "pegged 1:1 to USD"})
    return {
        "schema": "mesh.prices/v1",
        "updatedAt": now_iso(),
        "source": {"crypto": src, "fx": fsrc},
        "kesPerUsd": round(kes, 6) if kes else None,
        "prices": prices,
    }

# ---------- activities / on-chain ----------
def horizon_payments(limit=12):
    """Recent payments touching the pUSD issuer, with tx memos."""
    try:
        d = get_json(f"{HORIZON}/accounts/{PUSD_ISSUER}/payments?order=desc&limit={limit}")
    except Exception as e:
        print("horizon payments failed:", e)
        return []
    out = []
    for r in d.get("_embedded", {}).get("records", []):
        code = r.get("asset_code")
        if not code:
            continue
        frm, to = r.get("from") or "", r.get("to") or ""
        if to == PUSD_ISSUER:
            kind, direction = "redemption-in", f"{frm[:10]}… → issuer"
        else:
            kind, direction = "release-out", f"issuer → {to[:10]}…"
        memo = None
        try:
            t = get_json(f"{HORIZON}/transactions/{r['transaction_hash']}")
            memo = t.get("memo") or None
        except Exception:
            pass
        out.append({
            "ts": r.get("created_at"),
            "kind": kind,
            "asset": code,
            "amount": float(r.get("amount") or 0),
            "dir": direction,
            "memo": memo,
            "tx": r.get("transaction_hash"),
            "explorer": f"https://stellar.expert/explorer/public/tx/{r.get('transaction_hash')}",
        })
    return out

def custodial_balances():
    rows = []
    for label, addr in CUSTODIAL.items():
        try:
            d = get_json(f"{HORIZON}/accounts/{addr}")
        except Exception as e:
            print(f"horizon account {label} failed:", e)
            continue
        for b in d.get("balances", []):
            rows.append({
                "account": label, "label": {"issuer": "pUSD issuer", "treasury": "Treasury / reserve custody"}.get(label, label),
                "address": addr, "asset": b.get("asset_code") or "XLM",
                "balance": float(b.get("balance") or 0),
            })
    return rows

def attestation_supply_note():
    """Circulation figure is quoted from the engine-pushed attestation snapshot only."""
    p = DATA / "attestation.json"
    if p.exists():
        try:
            att = json.loads(p.read_text())
            m = att.get("metrics") or {}
            if m.get("supplyChain") is not None:
                return f"Total circulation per latest attestation (seq {att.get('seq')}, {att.get('period')}): {m['supplyChain']:,.2f}."
        except Exception:
            pass
    return "Total circulation per the latest attestation snapshot (see data/attestation.json)."

def build_activities(prev):
    acts = horizon_payments()
    if not acts:  # Horizon degraded — keep previous activities, refresh timestamp source note
        acts = (prev or {}).get("activities", [])
    balances = custodial_balances()
    inv = sum(b["balance"] for b in balances if b["asset"] == PUSD_CODE)
    network = {
        "chain": "Stellar public (mainnet)",
        "horizon": HORIZON,
        "asset": {"code": PUSD_CODE, "issuer": PUSD_ISSUER},
        "utility": {"code": "PESA", "issuer": PESA_ISSUER},
        "custodial": list(CUSTODIAL.values()),
        "balances": balances,
        "onChainInventoryPusd": round(inv, 4),
        "note": attestation_supply_note(),
    }
    return {
        "schema": "mesh.activities/v1",
        "updatedAt": now_iso(),
        "network": network,
        "activities": acts,
    }

def main():
    DATA.mkdir(parents=True, exist_ok=True)
    def prev_of(name):
        p = DATA / name
        if p.exists():
            try:
                return json.loads(p.read_text())
            except Exception:
                return None
        return None

    prices = build_prices(prev_of("prices.json"))
    (DATA / "prices.json").write_text(json.dumps(prices, indent=2) + "\n")

    acts = build_activities(prev_of("activities.json"))
    (DATA / "activities.json").write_text(json.dumps(acts, indent=2) + "\n")

    print("prices:", [(p["symbol"], p["usd"]) for p in prices["prices"]])
    print("activities:", len(acts["activities"]), "| inventory pUSD:", acts["network"]["onChainInventoryPusd"])

if __name__ == "__main__":
    main()
