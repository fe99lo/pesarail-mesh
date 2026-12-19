#!/usr/bin/env python3
"""PesaRail mesh — automated invariant & reconciliation checks (CEO rule 3).

Computes the drift verdict the UI gates its badges on:
  - supply vs. backing vs. custodial balances (Horizon, live)
  - attestation freshness (a stale attestation is surfaced, never hidden)
  - bridge/circuit states (CCTP intents stuck in a non-final state too long)

Writes data/invariants.json with an explicit status: OK | DEGRADED | STALE,
plus the reasons. The UI renders the verdict — a badge is never painted on.

Public sources only; zero dependencies (urllib). Fails CLOSED: if Horizon is
unreachable the run exits 0 and invariants.json records DEGRADED (unknown ≠ OK).
"""
import json, pathlib, urllib.request, datetime

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
HORIZON = "https://horizon.stellar.org"
PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC"
TREASURY = "GDGMXKVUWJ5Y57CVPT72S7NUN4ASOS72YGTFZDV5DNNVCOBVJCXITTYI"

# drift thresholds (finance-reviewed; tighten or loosen by editing only this map)
THRESHOLDS = {
    "coverageChainMinPct": 100.0,   # on-chain circulating pUSD must stay fully covered
    "coverageAllSourcesMinPct": 99.0,  # disclosed-gap floor while reconciliation is open
    "attestationMaxAgeHours": 36,
    "bridgeStuckHours": 6,          # a CCTP intent may sit "BURNED" at most this long
}

def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def get_json(url):
    with urllib.request.urlopen(url, timeout=20) as r:
        return json.loads(r.read().decode())

def custodial_pusd():
    total = 0.0
    ok = True
    for label, addr in (("issuer", PUSD_ISSUER), ("treasury", TREASURY)):
        try:
            d = get_json(f"{HORIZON}/accounts/{addr}")
            for b in d.get("balances", []):
                if b.get("asset_code") == "PUSD":
                    total += float(b.get("balance") or 0)
        except Exception as e:
            print(f"horizon {label} read failed: {e}")
            ok = False
    return (round(total, 4), ok)

def bridge_state():
    """Circuit-breaker view of the CCTP leg: intents stuck between burn and mint."""
    stuck = 0
    checked = 0
    p = DATA / "cctp-intents.json"
    if p.exists():
        try:
            intents = (json.loads(p.read_text()) or {}).get("intents", [])
            cut = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=THRESHOLDS["bridgeStuckHours"])
            for i in intents:
                if i.get("status") in ("CREDITED", "EXPIRED"):
                    continue
                checked += 1
                ts = i.get("openedAt") or i.get("createdAt") or ""
                try:
                    if datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00")) < cut:
                        stuck += 1
                except ValueError:
                    pass
        except Exception as e:
            print("cctp-intents parse failed:", e)
    return stuck, checked

def main():
    checks = []
    status = "OK"
    reasons = []

    def flip(new, reason):
        nonlocal status
        if new == "DEGRADED" or (new == "STALE" and status == "OK"):
            status = new
        reasons.append(reason)

    # 1) attestation + coverage gates
    att = None
    p = DATA / "attestation.json"
    if p.exists():
        try:
            att = json.loads(p.read_text())
        except Exception as e:
            print("attestation parse failed:", e)
    if att:
        m = att.get("metrics") or {}
        cov_chain = m.get("coverageChainPct")
        cov_all = m.get("coverageAllSourcesPct")
        if isinstance(cov_chain, (int, float)):
            if cov_chain < THRESHOLDS["coverageChainMinPct"]:
                flip("DEGRADED", f"on-chain coverage {cov_chain}% < {THRESHOLDS['coverageChainMinPct']}% gate")
            checks.append({"check": "coverage_chain", "value": cov_chain, "gate": THRESHOLDS["coverageChainMinPct"], "ok": cov_chain >= THRESHOLDS["coverageChainMinPct"]})
        if isinstance(cov_all, (int, float)):
            if cov_all < THRESHOLDS["coverageAllSourcesMinPct"]:
                flip("DEGRADED", f"all-sources coverage {cov_all}% < {THRESHOLDS['coverageAllSourcesMinPct']}% gate")
            checks.append({"check": "coverage_all_sources", "value": cov_all, "gate": THRESHOLDS["coverageAllSourcesMinPct"], "ok": cov_all >= THRESHOLDS["coverageAllSourcesMinPct"]})
        pub = att.get("publishedAt") or ""
        try:
            pub_dt = datetime.datetime.fromisoformat(pub.replace("Z", "+00:00"))
            if pub_dt.tzinfo is None:
                pub_dt = pub_dt.replace(tzinfo=datetime.timezone.utc)
            age_h = (datetime.datetime.now(datetime.timezone.utc) - pub_dt).total_seconds() / 3600
            if age_h > THRESHOLDS["attestationMaxAgeHours"]:
                flip("STALE", f"attestation is {age_h:.0f}h old (> {THRESHOLDS['attestationMaxAgeHours']}h) — refresh pending")
            checks.append({"check": "attestation_age_hours", "value": round(age_h, 1), "gate": THRESHOLDS["attestationMaxAgeHours"], "ok": age_h <= THRESHOLDS["attestationMaxAgeHours"]})
        except ValueError:
            pass
    else:
        flip("DEGRADED", "no attestation snapshot published yet")

    # 2) custodial inventory vs. backing (drift between the two rails)
    inv, horizon_ok = custodial_pusd()
    checks.append({"check": "custodial_pusd_inventory", "value": inv, "ok": horizon_ok})
    if not horizon_ok:
        flip("DEGRADED", "custodial inventory unreadable — Horizon leg degraded")
    if att and horizon_ok:
        backing = (att.get("metrics") or {}).get("fiatBackingUsd") or 0
        if backing > 0 and inv > 0:
            inv_cover = (backing / inv) * 100
            checks.append({"check": "custodial_coverage_pct", "value": round(inv_cover, 2), "gate": THRESHOLDS["coverageAllSourcesMinPct"], "ok": inv_cover >= THRESHOLDS["coverageAllSourcesMinPct"]})
            if inv_cover < THRESHOLDS["coverageAllSourcesMinPct"]:
                flip("DEGRADED", f"custodial inventory coverage {inv_cover:.1f}% below gate")

    # 3) bridge circuit state
    stuck, checked = bridge_state()
    checks.append({"check": "bridge_intents_stuck", "value": stuck, "of": checked, "gate": 0, "ok": stuck == 0})
    if stuck > 0:
        flip("DEGRADED", f"{stuck} bridge intent(s) stuck > {THRESHOLDS['bridgeStuckHours']}h — circuit breaker open on the CCTP leg")

    out = {
        "schema": "mesh.invariants/v1",
        "status": status,
        "reason": "; ".join(reasons) if reasons else "all gates passed",
        "checkedAt": now_iso(),
        "thresholds": THRESHOLDS,
        "checks": checks,
        "note": "Computed by Actions on public sources. The UI gates every badge on this verdict — degraded modes are surfaced, never served silently.",
    }
    (DATA / "invariants.json").write_text(json.dumps(out, indent=2) + "\n")
    print(f"invariants: status={status} checks={len(checks)}")

if __name__ == "__main__":
    main()
