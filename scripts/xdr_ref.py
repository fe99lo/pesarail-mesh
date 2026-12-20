#!/usr/bin/env python3
"""xdr_ref.py — an INDEPENDENT XDR encoder for the PesaRail tx body.

Purpose: the tx-parity gate (ts/tests/tx-parity.test.mjs) verifies the new
liquidity-pool operations against THIS encoder, written separately from the
JS. Two independent implementations agreeing byte-for-byte is the strongest
offline guarantee the envelope is correct before it ever touches mainnet.

Usage:  python3 scripts/xdr_ref.py '<spec-json>'
Input:  {"sourceG": "G...", "sequence": "42", "memo": null|"text",
         "operations": [ ... same shapes as tx.ts ... ]}
Output: hex of the TransactionV1 body.
"""
import json
import struct
import sys

def u32(v): return struct.pack(">I", v)
def i32(v): return struct.pack(">i", v)
def i64(v): return struct.pack(">q", v)
def u64(v): return struct.pack(">Q", v)

def pad(b):  # opaque<X> → pad to 4
    return b + b"\x00" * ((4 - len(b) % 4) % 4)

def opaque_fixed(b): return pad(b)
def opaque_var(b): return u32(len(b)) + pad(b)
def account_id(g):
    return u32(0) + opaque_fixed(strkey32(g))

B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
def strkey32(g):
    clean = g.strip().upper()
    bits = acc = 0
    out = bytearray()
    for ch in clean:
        acc = (acc << 5) | B32.index(ch)
        bits += 5
        if bits >= 8:
            bits -= 8
            out.append((acc >> bits) & 0xFF)
    return bytes(out[1:-2])  # drop version byte and the 2 checksum bytes

def asset(a):
    if a["type"] == "native":
        return u32(0)
    if a["type"] == "poolShare":
        return u32(3) + u32(0) + opaque_fixed(bytes.fromhex(a["poolIdHex"]))
    n = 1 if a["type"] == "alphanum4" else 2
    width = 4 if n == 1 else 12
    code = a["code"].encode()
    issuer = account_id(a["issuer"])
    return u32(n) + opaque_fixed(code.ljust(width, b"\x00")[:width]) + issuer

PRICE_ORDER = ["createAccount", "payment", "pathPaymentStrictReceive",
               "manageSellOffer", "changeTrust", "manageBuyOffer",
               "pathPaymentStrictSend", "beginSponsor", "endSponsor",
               "liquidityPoolDeposit", "liquidityPoolWithdraw"]
OP_ID = {"createAccount": 0, "payment": 1, "pathPaymentStrictReceive": 2,
         "manageSellOffer": 3, "changeTrust": 6, "manageBuyOffer": 12,
         "pathPaymentStrictSend": 13, "beginSponsor": 16, "endSponsor": 17,
         "liquidityPoolDeposit": 22, "liquidityPoolWithdraw": 23}

def stroops(amount):
    s = str(amount)
    neg = s.startswith("-")
    s = s.lstrip("-")
    i, _, f = s.partition(".")
    f = (f + "0000000")[:7]
    v = int(i or "0") * 10_000_000 + int(f or "0")
    return -v if neg else v

def op(o):
    out = u32(1 if o.get("src") else 0)
    if o.get("src"):
        out += account_id(o["src"])
    k = o["kind"]
    out += u32(OP_ID[k])
    if k == "payment":
        out += account_id(o["destination"]) + asset(o["asset"]) + i64(stroops(o["amount"]))
    elif k == "createAccount":
        out += account_id(o["destination"]) + i64(stroops(o["amount"]))
    elif k == "changeTrust":
        out += asset(o["asset"]) + i64(stroops(o["limit"]))
    elif k in ("manageSellOffer", "manageBuyOffer"):
        if k == "manageSellOffer":
            # ManageSellOfferOp: selling · buying · amount · price · offerID
            out += asset(o["selling"]) + asset(o["buying"]) + i64(stroops(o["amount"])) + i32(o["price"]["n"]) + i32(o["price"]["d"]) + i64(o.get("offerId", 0))
        else:
            # ManageBuyOfferOp — offerID FIRST (protocol fix verified against
            # stellar-transaction.x): offerID · assetToBuy · assetToSell ·
            # amount · price. The old JS wrote sell-order here, which made
            # every in-app resting buy offer malformed on the wire.
            out += i64(o.get("offerId", 0)) + asset(o["buying"]) + asset(o["selling"]) + i64(stroops(o["amount"])) + i32(o["price"]["n"]) + i32(o["price"]["d"])
    elif k == "pathPaymentStrictSend":
        out += asset(o["sendAsset"]) + i64(stroops(o["sendAmount"])) + account_id(o["destination"]) + asset(o["destAsset"]) + i64(stroops(o["destMin"])) + u32(len(o["destPath"])) + b"".join(asset(a) for a in o["destPath"])
    elif k == "pathPaymentStrictReceive":
        out += asset(o["sendAsset"]) + i64(stroops(o["sendMax"])) + account_id(o["destination"]) + asset(o["destAsset"]) + i64(stroops(o["destAmount"])) + u32(len(o["destPath"])) + b"".join(asset(a) for a in o["destPath"])
    elif k == "beginSponsor":
        out += account_id(o["sponsored"])
    elif k == "endSponsor":
        pass
    elif k == "liquidityPoolDeposit":
        out += opaque_fixed(bytes.fromhex(o["poolIdHex"])) + i64(stroops(o["maxAmountA"])) + i64(stroops(o["maxAmountB"])) + i32(o["minPrice"]["n"]) + i32(o["minPrice"]["d"]) + i32(o["maxPrice"]["n"]) + i32(o["maxPrice"]["d"])
    elif k == "liquidityPoolWithdraw":
        out += opaque_fixed(bytes.fromhex(o["poolIdHex"])) + i64(stroops(o["amount"])) + i64(stroops(o["minAmountA"])) + i64(stroops(o["minAmountB"]))
    else:
        raise ValueError(f"unknown op {k}")
    return out

def body(spec):
    out = account_id(spec["sourceG"]) + u32(100 * len(spec["operations"])) + u64(int(spec["sequence"]))
    out += u32(1) + u64(0) + u64(180)
    if spec.get("memo"):
        out += u32(1) + opaque_var(spec["memo"].encode()[:28])
    else:
        out += u32(0)
    out += u32(len(spec["operations"])) + b"".join(op(o) for o in spec["operations"])
    out += u32(0)
    return out

if __name__ == "__main__":
    spec = json.loads(sys.argv[1])
    print(body(spec).hex())
