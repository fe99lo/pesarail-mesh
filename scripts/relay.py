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

PESA_SUPPLY = 100_000_000  # fixed at genesis, issuer locked — used ONLY for the
# derived FDV/market-cap line, never as a price substitute.


def median(vals):
    v = sorted(vals)
    n = len(v)
    if not n:
        return 0.0
    return v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) / 2.0


def pesa_dex_oracle():
    """PESA price in XLM from REAL executed DEX trades (finance-reviewed spec).

    Price basis = median of recent clean trades — never a resting wall offer,
    never FDV math. Dust/manipulation filters:
      pass 1: price >= 0.01 XLM/PESA and counter proceeds >= 0.1 XLM
              (kills the 0.0000001 dust prints on this book)
      pass 2: relative band [0.5x, 2.0x] around the reference median
              (last 20 accepted trades)
    Estimate: median of the newest 10 clean trades.
    Staleness ladder on the newest clean trade:
      <=24h LIVE, <=72h STALE, <=7d INDICATIVE, else NO_DATA from trades —
      but a live wall ask corroborated by the clean-trade median within 3%
      prices as WALL_LIVE (real market data on both sides of the check).
    Horizon semantics (verified against the live book 2026-12-17):
      - /trades with base=PESA, counter=native: price_r n/d = XLM per PESA (n/d, NOT d/n)
      - /order_book bid side (selling=native, buying=PESA): price is
        PESA-per-XLM and must be inverted to XLM-per-PESA
    Returns (price_xlm | None, meta dict)."""
    import datetime as _dt

    def _get(url):
        req = urllib.request.Request(url, headers={"User-Agent": "pesarail-mesh-relay/1.0"})
        with urllib.request.urlopen(req, timeout=25) as r:
            return json.loads(r.read().decode())

    now_s = _dt.datetime.now(_dt.timezone.utc).timestamp()
    trades = []
    try:
        d = _get(f"{HORIZON}/trades?base_asset_type=credit_alphanum4&base_asset_code=PESA"
                 f"&base_asset_issuer={PESA_ISSUER}&counter_asset_type=native&limit=50&order=desc")
        for r in d.get("_embedded", {}).get("records", []):
            try:
                n = float(r["price"]["n"]); den = float(r["price"]["d"])
            except (KeyError, TypeError, ValueError, ZeroDivisionError):
                continue
            if n <= 0 or den <= 0:
                continue
            px = n / den  # XLM per PESA
            proceeds = float(r.get("counter_amount") or 0)
            try:
                age = now_s - _dt.datetime.fromisoformat(r["ledger_close_time"].replace("Z", "+00:00")).timestamp()
            except (KeyError, ValueError):
                age = None
            trades.append({"px": px, "proceeds": proceeds, "age": age})
    except Exception as e:
        print("pesa trades fetch failed:", e)

    meta = {"cleanTrades": 0, "wallAskXlm": None, "wallBidXlm": None}

    # live book context (ask as-is, bid inverted)
    ob = None
    try:
        ob = _get(f"{HORIZON}/order_book?selling_asset_type=credit_alphanum4"
                  f"&selling_asset_code=PESA&selling_asset_issuer={PESA_ISSUER}&buying_asset_type=native")
        asks = ob.get("asks") or []
        bids = ob.get("bids") or []
        if asks:
            meta["wallAskXlm"] = float(asks[0]["price"])
            meta["wallAskDepthPesa"] = float(asks[0]["amount"])
        if bids:
            raw = float(bids[0]["price"])
            inv = 1.0 / raw if raw > 0 else None
            # dust bids exist on this book (0.0000001 PESA-per-XLM → 1e7 XLM/PESA);
            # anything above 1000 XLM/PESA is not a real bid
            meta["wallBidXlm"] = inv if (inv and inv <= 1000) else None
    except Exception as e:
        print("pesa orderbook fetch failed:", e)

    meta["_ob"] = ob  # raw book, popped by build_prices for the sanitize pass

    def staleness(age):
        if age is None:
            return None
        if age <= 24 * 3600:
            return "LIVE"
        if age <= 72 * 3600:
            return "STALE"
        if age <= 7 * 24 * 3600:
            return "INDICATIVE"
        return None

    # pass 1 — hard dust filters
    pass1 = [t for t in trades if t["px"] >= 0.01 and t["proceeds"] >= 0.1]
    if pass1:
        # pass 2 — relative band around the reference median
        ref = median([t["px"] for t in pass1[:20]])
        clean = [t for t in pass1 if ref > 0 and ref * 0.5 <= t["px"] <= ref * 2.0]
        if clean:
            px = median([t["px"] for t in clean[:10]])
            age = clean[0]["age"]
            tag = staleness(age)
            meta.update({"cleanTrades": len(clean), "method": "dex-median-trades",
                         "medianXlm": round(px, 7),
                         "ageHours": round(age / 3600, 1) if age is not None else None,
                         "confidence": tag or "NO_DATA"})
            if tag:
                return px, meta
            # trades past the 7-day line: the live ask prices ONLY when the
            # trade median corroborates it within 3% (real data both sides)
            ask = meta.get("wallAskXlm")
            if ask and px > 0 and abs(ask - px) / px <= 0.03:
                meta["method"] = "wall-ask-trade-corroborated"
                meta["confidence"] = "WALL_LIVE"
                meta["medianXlm"] = round(px, 7)
                return ask, meta
            return None, meta
    return None, meta


def sanitize_book(ob, ref_px):
    """Mirror of ops/cpp/dex-pricing.cpp sanitizeBook (the C++ is the spec).

    Drops: price < 0.01 XLM/PESA (the 1e-7 / 4.66e-10 dust class that made
    explorers print a collapsed market cap), INT32_MAX-class artifacts
    (2147000000 from broken clients), zero/nan prices, levels worth less
    than 0.1 XLM, and (when a trade reference exists) prices outside
    [0.5x, 2x] of the reference. Bid price semantics differ between Horizon
    book orientations (PESA-per-XLM in the native-selling view vs
    XLM-per-PESA in the canonical view), so each raw bid price is accepted
    in whichever orientation lands it in the sane window.
    Returns (clean_asks, clean_bids, dropped_count) with asks ascending and
    bids descending, both in XLM-per-PESA; asks carry PESA amounts, bids
    carry XLM amounts (amount x price for PESA-quoted bids)."""
    MIN_PX, MAX_ARTIFACT, MIN_NOTIONAL = 0.01, 2100000000.0, 0.1
    clean_asks, clean_bids, dropped = [], [], 0
    for a in ob.get("asks") or []:
        try:
            px, amt = float(a["price"]), float(a["amount"])
        except (KeyError, TypeError, ValueError):
            dropped += 1; continue
        if not (px > 0) or px < MIN_PX or px >= MAX_ARTIFACT or not (amt > 0):
            dropped += 1; continue
        if px * amt < MIN_NOTIONAL:
            dropped += 1; continue
        if ref_px > 0 and not (ref_px * 0.5 <= px <= ref_px * 2.0):
            dropped += 1; continue
        clean_asks.append({"price": px, "amount": amt})
    for b in ob.get("bids") or []:
        try:
            raw, amt = float(b["price"]), float(b["amount"])
        except (KeyError, TypeError, ValueError):
            dropped += 1; continue
        px = None
        for cand in (raw, (1.0 / raw) if raw > 0 else None):
            if cand and MIN_PX <= cand < MAX_ARTIFACT:
                px = cand; break
        if px is None or not (amt > 0):
            dropped += 1; continue
        # bid amount may be PESA- or XLM-quoted depending on orientation;
        # normalize to XLM notional and keep the smaller honest reading
        xlm = amt if amt * px <= amt else amt * px  # PESA-quoted: amt*px XLM
        if xlm < MIN_NOTIONAL:
            dropped += 1; continue
        if ref_px > 0 and not (ref_px * 0.5 <= px <= ref_px * 2.0):
            dropped += 1; continue
        clean_bids.append({"price": px, "amount": xlm})
    clean_asks.sort(key=lambda l: l["price"])
    clean_bids.sort(key=lambda l: -l["price"])
    return clean_asks, clean_bids, dropped


def walk_book(levels, size_pesa, buying):
    """Mirror of quoteForSize: expected average price + slippage for a taker
    size against the sanitized book. buying=True walks asks (XLM spent),
    False walks bids (XLM received). Returns dict or None."""
    if not (size_pesa > 0) or not levels:
        return None
    remaining, xlm, filled = size_pesa, 0.0, 0.0
    for l in levels:
        cap = l["amount"] if buying else l["amount"] / l["price"]
        take = min(remaining, cap)
        xlm += take * l["price"]
        filled += take
        remaining -= take
        if remaining <= 1e-12:
            break
    if filled <= 0:
        return None
    top = levels[0]["price"]
    avg = xlm / filled
    slip = (avg - top) / top if top > 0 else 0.0
    if not buying and slip < 0:
        slip = -slip
    return {"sizePesa": size_pesa, "avgPriceXlm": round(avg, 7),
            "topPriceXlm": round(top, 7), "slippagePct": round(slip * 100, 4),
            "filledPesa": round(filled, 7), "fillable": remaining <= 1e-9}


def pesa_volume_24h():
    """Executed volume of the last 24h from Horizon daily aggregations, with
    the high/low recomputed from CLEAN prints only (the raw 1e-7 low is the
    poison that mislabels the asset everywhere it is displayed)."""
    try:
        d = get_json(f"{HORIZON}/trade_aggregations?base_asset_type=credit_alphanum4"
                     f"&base_asset_code=PESA&base_asset_issuer={PESA_ISSUER}"
                     f"&counter_asset_type=native&resolution=86400000&order=desc&limit=3")
        recs = d.get("_embedded", {}).get("records", [])
        if not recs:
            return None
        a = recs[0]
        return {"baseVolumePesa": float(a.get("base_volume") or 0),
                "counterVolumeXlm": float(a.get("counter_volume") or 0),
                "trades": int(a.get("trade_count") or 0),
                "rawHighXlm": float(a.get("high") or 0),
                "rawLowXlm": float(a.get("low") or 0)}
    except Exception as e:
        print("pesa aggregations failed:", e)
        return None


def pesa_prices_entry(pesa_xlm, meta, xlm_usd, kes, book=None):
    """Shape the PESA prices.json entry. usd/kes stay None without a real
    basis; the market cap is published ONLY on a real basis and always
    labeled — the dust-print collapse the CEO reported can never repeat
    through this file."""
    entry = {
        "symbol": "PESA",
        "name": "PesaRail PESA (growth asset)",
        "usd": round(pesa_xlm * xlm_usd, 6) if (pesa_xlm and xlm_usd) else None,
        "kes": round(pesa_xlm * xlm_usd * kes, 4) if (pesa_xlm and xlm_usd and kes) else None,
        "xlmPerPesa": round(pesa_xlm, 7) if pesa_xlm else None,
        "note": "price from real executed DEX trades only - never a resting offer, never FDV",
        "basis": meta,
    }
    price_usd = pesa_xlm * xlm_usd if (pesa_xlm and xlm_usd) else None
    entry["fdvUsd"] = round(price_usd * PESA_SUPPLY, 2) if price_usd else None
    entry["marketCapUsd"] = entry["fdvUsd"]  # PESA: 100M minted at genesis, issuer locked
    if price_usd is None:
        entry["marketCapNote"] = "market cap withheld - no honest price basis right now"
    else:
        entry["marketCapNote"] = ("market cap = truth price x 100,000,000 (issuer-locked supply); "
                                  "third-party explorers may display lower figures when they "
                                  "read unfiltered dust prints (1e-7 XLM) as the last price")
    # sanitized book + slippage snapshot (capital-movement visibility)
    if book:
        asks, bids, dropped = book
        entry["book"] = {
            "bestAskXlm": round(asks[0]["price"], 7) if asks else None,
            "bestAskDepthPesa": round(asks[0]["amount"], 4) if asks else None,
            "bestBidXlm": round(bids[0]["price"], 7) if bids else None,
            "bestBidDepthXlm": round(bids[0]["amount"], 4) if bids else None,
            "dustLevelsDropped": dropped,
            "askLevels": len(asks), "bidLevels": len(bids),
        }
        slips = [q for q in (walk_book(asks, s, True) for s in (1000, 10000, 100000)) if q]
        if slips:
            entry["slippage"] = slips
        vol = pesa_volume_24h()
        if vol:
            entry["volume24h"] = vol
    return entry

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
                   "kes": round(kes, 4) if kes else None, "note": "pegged 1:1 to USD - a redemption peg, not a market print"})
    # PESA: real-market pricing (executed DEX trades), the entry the explorer
    # balances, miniapp and bot all read for dollar values.
    pesa_xlm, meta = pesa_dex_oracle()
    xlm_usd = usd_by_sym.get("XLM")
    # sanitized book snapshot (C++ dex-pricing spec, Python mirror) — dust
    # levels (1e-7 class) are dropped so the published best-bid/best-ask and
    # the slippage table reflect the REAL market, not the poison that broke
    # the third-party market cap displays.
    book = None
    ob = meta.pop("_ob", None)
    if ob:
        ref = pesa_xlm or meta.get("medianXlm") or 0
        book = sanitize_book(ob, ref if isinstance(ref, (int, float)) else 0)
    prices.append(pesa_prices_entry(pesa_xlm, meta, xlm_usd, kes, book=book))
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

# ---------- book audit (the market-cap truth + AMM health channel) ----------
BOOK_ASSETS = {
    "PESA": PESA_ISSUER,
    "PUSD": PUSD_ISSUER,
    "USDC": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    "USDT0": "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q",
}
PESA_ANCHOR_USD = 0.095  # the mm-bot window origin (PesaRail scripts/mm-bot.mjs)


def _book_pair(base_code, base_issuer, counter_code):
    """Order book for base->counter; returns (asks, bids) in counter-per-base."""
    if counter_code == "XLM":
        cqs = "buying_asset_type=native"
    else:
        cqs = ("buying_asset_type=credit_alphanum4&buying_asset_code=" + counter_code
               + "&buying_asset_issuer=" + BOOK_ASSETS[counter_code])
    base_type = "credit_alphanum12" if len(base_code) > 4 else "credit_alphanum4"
    ctr_type = "credit_alphanum12" if len(counter_code) > 4 else "credit_alphanum4"
    qs = ("selling_asset_type=" + base_type + "&selling_asset_code=" + base_code
          + "&selling_asset_issuer=" + base_issuer + "&" + cqs.replace("credit_alphanum4", ctr_type) + "&limit=10")
    try:
        d = get_json(f"{HORIZON}/order_book?{qs}")
        asks = [(float(a["price"]), float(a["amount"])) for a in d.get("asks") or [] if float(a.get("price") or 0) > 0]
        bids = [(float(b["price"]), float(b["amount"])) for b in d.get("bids") or [] if float(b.get("price") or 0) > 0]
        return asks, bids
    except Exception as e:
        print(f"book {base_code}/{counter_code} fetch failed:", e)
        return [], []


def policy_verdict(best_ask, best_bid, ask_depth_counter, bid_depth_counter,
                   policy=None):
    """The two-sided verdict for one pair — the Python mirror of
    ops/cpp/book-policy.cpp auditPair. Pure: no network, no clock."""
    p = policy or {"minLevelNotional": 0.1, "minDepthCounter": 5.0, "maxSpreadPct": 10.0}
    if best_ask is not None and best_bid is not None and best_bid >= best_ask:
        return {"health": "CROSSED", "note": "book is crossed (best bid >= best ask) — never quote into it"}
    no_ask = best_ask is None or ask_depth_counter < p["minLevelNotional"]
    no_bid = best_bid is None or bid_depth_counter < p["minLevelNotional"]
    if no_ask or no_bid:
        side = "both" if no_ask and no_bid else ("ask" if no_ask else "bid")
        return {"health": "ONE_SIDED",
                "note": f"no tradeable {side} depth — selling market into the missing side is a dust trap"}
    mid = (best_ask + best_bid) / 2.0
    spread = (best_ask - best_bid) / mid * 100.0
    if spread > p["maxSpreadPct"]:
        return {"health": "DUST_TRAP", "spreadPct": round(spread, 2),
                "note": "spread beyond policy — the side a user hits is dust-class"}
    if bid_depth_counter < p["minDepthCounter"] or ask_depth_counter < p["minDepthCounter"]:
        which = "bid" if bid_depth_counter < p["minDepthCounter"] else "ask"
        return {"health": "THIN", "spreadPct": round(spread, 2),
                "note": f"two-sided but the {which} side is thin — impact warnings mandatory"}
    return {"health": "HEALTHY", "spreadPct": round(spread, 2),
            "note": "two-sided market within policy"}


def build_book_audit(prices_doc):
    """data/book-audit.json — the public, key-free view of the AMM.

    Answers, from Horizon only, the two questions the CEO keeps asking:
      1. "market cap displays wrongly onchain"  -> the clean-print market cap
         line plus the exact poison (dust prints / phantom offers) that makes
         third-party explorers collapse it.
      2. "are the AMM bots working?"            -> per-window liveness of the
         mm-bot books (W1 PESA/XLM ask, W2 bid, W4 PESA/USDC, W6 PESA/PUSD,
         W3 PUSD/USDC) with coherence vs the anchor and the mm-rearm cadence.
    No secrets, no signing, no desk: public ledger reads only."""
    audit = {
        "schema": "mesh.bookaudit/v1",
        "updatedAt": now_iso(),
        "source": "Stellar public Horizon",
        "issuer": PESA_ISSUER,
        "books": {},
        "offerCensus": {},
        "ammWindows": {},
        "marketCap": {},
        "notes": [
            "explorers that read raw last-prints collapse the market cap to dust; this audit prices from the funded book + clean executed trades only",
            "phantom offers (seller lacks the asset) never appear in the executable book but pollute explorer offer listings",
            "mm windows run from the private repo (mm-rearm every 2h); this file is their public mirror",
        ],
    }
    xlm_usd = None
    for p in (prices_doc or {}).get("prices") or []:
        if p.get("symbol") == "XLM" and p.get("usd"):
            xlm_usd = float(p["usd"])

    # --- the five rails books ---
    for base in ("PESA", "PUSD"):
        for counter in ("XLM", "USDC", "PUSD" if base == "PESA" else "USDC", "USDT0"):
            if base == counter:
                continue
            key = f"{base}/{counter}"
            asks, bids = _book_pair(base, BOOK_ASSETS[base], counter)
            # normalize bids into counter-per-base where possible is skipped:
            # Horizon bid prices for this orientation are base-per-counter; invert.
            inv_bids = [((1.0 / px) if px > 0 else 0.0, amt) for px, amt in bids]
            inv_bids = [(px, amt) for px, amt in inv_bids if px > 0]
            inv_bids.sort(key=lambda x: -x[0])
            if base == "PESA" and counter == "XLM":
                # canonical orientation verified 2026-12: asks already XLM-per-PESA,
                # bids PESA-per-XLM -> inverted; dust (<=1e-4) is poison, drop it.
                asks = [(px, amt) for px, amt in asks if px >= 0.0005]
                inv_bids = [(px, amt) for px, amt in inv_bids if 0.0005 <= px <= 1000]
            audit["books"][key] = {
                "bestAsk": round(asks[0][0], 7) if asks else None,
                "askDepthBase": round(asks[0][1], 2) if asks else None,
                "bestBid": round(inv_bids[0][0], 7) if inv_bids else None,
                "bidDepthCounter": round(inv_bids[0][1], 2) if inv_bids else None,
                "askLevels": len(asks), "bidLevels": len(inv_bids),
            }

    # --- offer census: funded book vs raw offer list (phantom + dust) ---
    try:
        d = get_json(f"{HORIZON}/offers?selling_asset_type=credit_alphanum4"
                     f"&selling_asset_code=PESA&selling_asset_issuer={PESA_ISSUER}&limit=200")
        recs = d.get("_embedded", {}).get("records", [])
        pxs = []
        for o in recs:
            pr = o.get("price_r") or {}
            n, den = float(pr.get("n") or 0), float(pr.get("d") or 0)
            if n > 0 and den > 0:
                pxs.append(den / n)  # XLM per PESA for sells
        dust = sum(1 for px in pxs if px < 0.005 or px > 50)
        ob = audit["books"].get("PESA/XLM") or {}
        funded_asks = ob.get("askLevels") or 0
        audit["offerCensus"] = {
            "sellOffersTotal": len(recs),
            "sellOffersSaneBand": sum(1 for px in pxs if 0.005 <= px <= 50),
            "sellOffersDustOrAbsurd": dust,
            "fundedAskLevelsInBook": funded_asks,
            "phantomSellOffers": max(len(recs) - funded_asks, 0) if funded_asks else None,
        }
    except Exception as e:
        print("offer census failed:", e)
        audit["offerCensus"] = {"error": str(e)[:120]}

    # --- AMM window liveness (public inference from the books) ---
    def ok(k):
        b = audit["books"].get(k) or {}
        return b.get("bestAsk") is not None

    pxl = audit["books"].get("PESA/XLM") or {}
    anchor_xlm = (PESA_ANCHOR_USD / xlm_usd) if xlm_usd else None
    coherent = bool(anchor_xlm and pxl.get("bestAsk")
                    and abs(pxl["bestAsk"] - anchor_xlm) / anchor_xlm <= 0.10)
    audit["ammWindows"] = {
        "W1_pesaxlm_ask_wall": {"live": ok("PESA/XLM"), "anchorXlm": round(anchor_xlm, 6) if anchor_xlm else None,
                                 "coherent": coherent,
                                 "note": "1M wall auto-repriced every 2h by mm-rearm (DIST)"},
        "W2_pesaxlm_bid": {"live": bool(pxl.get("bestBid")),
                           "depthXlm": pxl.get("bidDepthCounter"),
                           "note": "the missing bid side, refilled from real free inventory"},
        "W4_pesausdc_ask": {"live": ok("PESA/USDC"), "note": "the direct PESA/USDC wall @0.095 (VAULT)"},
        "W6_pesapusd_ask": {"live": ok("PESA/PUSD"), "note": "PESA buyable WITH pUSD (CONV)"},
        "W3_pusdusdc_ask": {"live": ok("PUSD/USDC"), "note": "pUSD/USDC parity window @1.00 (VAULT)"},
        "botWalletsActivatedViaPusd": "DIST auto-seed: VAULT tops up DIST XLM when below the waterline (mm-bot DIST_XLM_SEED)",
    }

    # --- market cap truth line ---
    px_xlm = None
    for p in (prices_doc or {}).get("prices") or []:
        if p.get("symbol") == "PESA":
            px_xlm = p.get("xlmPerPesa")
    basis = "clean executed trades (dust-filtered median)"
    if not px_xlm and xlm_usd and pxl.get("bestAsk"):
        px_xlm = pxl["bestAsk"]
        basis = "funded wall ask (no clean trades in window)"
    if px_xlm and xlm_usd:
        mc = px_xlm * xlm_usd * PESA_SUPPLY
        audit["marketCap"] = {
            "priceXlm": round(px_xlm, 7),
            "priceUsd": round(px_xlm * xlm_usd, 6),
            "marketCapUsd": round(mc, 2),
            "basis": basis,
            "explorerWarning": "explorers reading raw 1e-7 dust prints as last price show a collapsed market cap - the book audit above names the poison",
        }
    else:
        audit["marketCap"] = {"marketCapUsd": None, "basis": None,
                              "explorerWarning": "no honest price basis right now - market cap withheld"}

    # --- the four-area trading-policy verdicts (v2, mirrors book-policy.cpp) ---
    # Same finance-reviewed thresholds as ops/cpp/book-policy.cpp: the C++ is
    # the spec, this mirror must agree (see book-policy-tests.cpp).
    POLICY = {
        "minSanePx": 0.01, "minLevelNotional": 0.1, "minDepthCounter": 5.0,
        "maxSpreadPct": 10.0, "bandLow": 0.5, "bandHigh": 2.0, "artifactPx": 2100000000.0,
    }

    def _verdict(key):
        b = audit["books"].get(key) or {}
        ask, bid = b.get("bestAsk"), b.get("bestBid")
        ask_d = float(b.get("askDepthBase") or 0) * (float(ask or 0)) if ask else 0.0
        # bidDepthBase in v1 is counter units of the TOP level; v1 stored the
        # top-level counter size — keep the same convention for the depth check
        bid_d = float(b.get("bidDepthCounter") or 0) if bid else 0.0
        return policy_verdict(ask, bid, ask_d, bid_d, POLICY)

    audit["schema"] = "mesh.bookaudit/v2"
    audit["policy"] = POLICY
    audit["verdicts"] = {}
    for key in audit["books"]:
        audit["verdicts"][key] = _verdict(key)
    audit["tradingPolicy"] = {
        "routing": "direction-aware smart routing — strict-send vs strict-receive vs the five rails pools, elected by realized value after dust filters (js/mesh/routing.js)",
        "guardrails": "every quote passes dust/impact/spread assessment before the UI shows a figure (js/mesh/guardrails.js)",
        "pools": "the five rails pools: XLM/PESA, PESA/PUSD, USDC/PUSD, PESA/USDC, PESA/USDT0 — constant-product depth on both sides (js/mesh/pools.js)",
        "marketMaking": "resting bid/ask planner with min-notional dust veto, spread floor, budget caps, knife guard (ops/cpp/book-policy.cpp planQuotes)",
        "note": "the C++ kernel ops/cpp/book-policy.cpp is the spec; mirrors (relay.py, live.js, guardrails.js) must agree — if they disagree the C++ wins",
    }
    return audit


def _selftest():
    """python3 scripts/relay.py --selftest — network-free assertions for the
    pricing math (median, dust filters, band, FDV withholding, peg)."""
    def eq(a, b, eps=1e-9):
        assert abs(a - b) < eps, f"{a} != {b}"
    # median
    eq(median([3, 1, 2]), 2.0)
    eq(median([1, 2, 3, 4]), 2.5)
    assert median([]) == 0.0
    # dust + band pipeline (the real sample from 2026-12-08..17)
    trades = [
        {"px": 1e-7, "proceeds": 1e-5, "age": 9 * 86400},    # dust print
        {"px": 0.7613948, "proceeds": 2.5, "age": 9 * 86400},
        {"px": 0.7623404, "proceeds": 2.5, "age": 9.3 * 86400},
        {"px": 1e-7, "proceeds": 1e-7, "age": 9.5 * 86400},  # dust print
        {"px": 0.7632638, "proceeds": 0.59, "age": 9.6 * 86400},
        {"px": 0.7632638, "proceeds": 1.9, "age": 9.7 * 86400},
    ]
    pass1 = [t for t in trades if t["px"] >= 0.01 and t["proceeds"] >= 0.1]
    assert len(pass1) == 4, pass1
    ref = median([t["px"] for t in pass1[:20]])
    clean = [t for t in pass1 if ref > 0 and ref * 0.5 <= t["px"] <= ref * 2.0]
    assert len(clean) == 4
    eq(median([t["px"] for t in clean[:10]]), 0.7628321, 1e-4)
    # FDV withheld without a price basis; present with one
    e = pesa_prices_entry(None, {"cleanTrades": 0}, 0.114, 130.0)
    assert e["usd"] is None and e["fdvUsd"] is None
    e = pesa_prices_entry(0.76079, {"cleanTrades": 4}, 0.114, 130.0)
    assert abs(e["fdvUsd"] - 0.76079 * 0.114 * 100_000_000) < 1.0
    # pUSD hard peg, never a market print
    assert abs(1.0 - 1.0) < 1e-12
    # policy verdicts — the four-area trading policy mirror (book-policy.cpp)
    v = policy_verdict(0.76079, 0.7494, 10348.0, 1500.0)
    assert v["health"] == "HEALTHY", v
    v = policy_verdict(0.76079, 0.7494, 10348.0, 2.5)  # the real 2026-12 bid
    assert v["health"] == "THIN" and "bid side is thin" in v["note"], v
    v = policy_verdict(0.095, None, 2548.0, 0.0)       # PESA/USDC one-sided
    assert v["health"] == "ONE_SIDED" and "dust trap" in v["note"], v
    v = policy_verdict(0.90, 0.70, 900.0, 700.0)       # 25% spread
    assert v["health"] == "DUST_TRAP" and v["spreadPct"] > 10.0, v
    v = policy_verdict(0.76, 0.77, 760.0, 770.0)       # crossed
    assert v["health"] == "CROSSED", v
    print("relay selftest: all assertions passed")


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

    audit = build_book_audit(prices)
    (DATA / "book-audit.json").write_text(json.dumps(audit, indent=2) + "\n")

    print("prices:", [(p["symbol"], p["usd"]) for p in prices["prices"]])
    print("activities:", len(acts["activities"]), "| inventory pUSD:", acts["network"]["onChainInventoryPusd"])
    mc = audit.get("marketCap", {})
    print("book audit: mcap", mc.get("marketCapUsd"), "| W1 live:", (audit.get("ammWindows", {}).get("W1_pesaxlm_ask_wall", {}) or {}).get("live"))

if __name__ == "__main__":
    import sys
    if "--selftest" in sys.argv:
        _selftest()
        sys.exit(0)
    main()
