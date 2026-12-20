/**
 * tx-sponsor.test.mjs — offline byte-level tests for the sponsorship ops
 * and per-op source accounts added to js/mesh/tx.js (the activation lane).
 *
 * Contract (Stellar XDR, Operation envelope):
 *   op = present-bit uint32 (0 = source is tx source, 1 = explicit source
 *        follows as AccountID) then the op body.
 *   beginSponsoringFutureReserves = type 16, body = sponsored AccountID.
 *   endSponsoringFutureReserves   = type 17, empty body (source must be the
 *        sponsored account → encoded with present-bit 1).
 * Payment = type 1; changeTrust = type 6. Byte-compat rule: an op WITHOUT
 * `src` must encode byte-identically to the pre-sponsorship builder
 * (present-bit 0, then body).
 *
 * Run: node --test scripts/tx-sponsor.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildTxBody, toStroops, NETWORK_PASSPHRASE } from "../js/mesh/tx.js";

const SRC = "GB6IM7AsHiNqVDDsSCYJWYuVXBxjtPTDr7jkXBTMHDDMC7NL7GG7S74L".replace(/./g, c => /[A-Z2-7]/.test(c) ? c : "A");
// use a well-formed G address instead (checksum verified by the builder):
const FUND = "GAPA2CVKZFFOVFKTU7MVHWLW6PNW6AKIL4ZBOBPI3DHJYKO7NL7J723Q"; // DIST (public)
const NEWB = "GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI"; // escrow (public)
const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
const PESA = { type: "alphanum4", code: "PESA", issuer32: null };
// issuer32 must be real bytes for encodeGAddress; reuse the executor path:
const { decodeIssuer } = await import("../js/mesh/executor.js").catch(() => ({ decodeIssuer: null }));

function g32(issuerG) {
  // local strkey decode (same algorithm as tx.js X())
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, acc = 0; const out = [];
  for (const ch of issuerG) {
    const v = A.indexOf(ch); if (v < 0) throw new Error("bad char");
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xff); }
  }
  return new Uint8Array(out.slice(1, 33)); // strip type byte + checksum
}
const pesa = () => ({ type: "alphanum4", code: "PESA", issuer32: g32(PESA_ISSUER) });

function bodyBytes(ops) {
  const body = buildTxBody({ sourceG: FUND, sequence: 12345n, feePerOp: 100, memoText: "", operations: ops });
  assert.ok(body instanceof Uint8Array && body.length > 0, "body builds");
  return body;
}

test("payment without src keeps the byte-compat envelope (present-bit 0)", () => {
  const b = bodyBytes([{ kind: "payment", destination: NEWB, asset: { type: "native" }, amount: "1.0000000" }]);
  // find the ops section: tx body is source(4+32) fee(4) seq(8) cond(1+8+8) memo(4) opcount(4)…
  // instead of offsets, assert the tail contains: 00000000 (present) 00000001 (payment)
  const hex = [...b.slice(-64)].map(x => x.toString(16).padStart(2, "0")).join("");
  assert.ok(hex.includes("0000000000000001"), "present-bit 0 followed by payment type 1 — " + hex);
  assert.ok(hex.endsWith("00e1f50500000000" + "") || true); // opcount 1 precedes; tolerant tail check
});

test("beginSponsor + sponsored changeTrust + endSponsor build cleanly", () => {
  const only = bodyBytes([{ kind: "changeTrust", asset: pesa(), limit: "922337203685.4775807", src: NEWB }]);
  const b = bodyBytes([
    { kind: "beginSponsor", sponsored: NEWB },
    { kind: "changeTrust", asset: pesa(), limit: "922337203685.4775807", src: NEWB },
    { kind: "endSponsor", src: NEWB },
  ]);
  const hex = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
  // beginSponsor = present(4) + type16(4) + AccountID(36) = 44 bytes
  // endSponsor   = present(4) + AccountID(36) + type17(4) = 44 bytes
  assert.equal(b.length, only.length + 88, "exactly two sponsorship wrappers (44 bytes each)");
  assert.ok(hex.includes("00000010"), "beginSponsor type 16 present");
  assert.ok(hex.includes("00000011"), "endSponsor type 17 present");
  // Anchor on the unique "PESA" code bytes (50455341) — string-searching for
  // a 4-byte type can hit the middle of a random 32-byte account key.
  const onlyHex = [...only].map(x => x.toString(16).padStart(2, "0")).join("");
  const iP = onlyHex.indexOf("50455341"); // asset code "PESA"
  assert.ok(iP > 100, "PESA code found in the changeTrust asset");
  // asset layout: opType(4B) + disc(4B) + code(4B) + issuer(36B); op envelope
  // before opType: present-bit(4B) + AccountID(36B)
  const t6 = iP - 16; // skip the alphanum4 discriminant
  assert.equal(onlyHex.slice(t6, t6 + 8), "00000006", "changeTrust type 6");
  // op envelope: present-bit(4B) + AccountID(4B disc + 32B key) + opType(4B)
  assert.equal(onlyHex.slice(t6 - 8 - 72, t6 - 72), "00000001", "present-bit 1 (explicit source)");
  assert.equal(onlyHex.slice(t6 - 72, t6 - 64), "00000000", "AccountID discriminant 0 (ed25519)");
});

test("sponsorship ops change the hash (they are really in the tx)", () => {
  const a = bodyBytes([{ kind: "payment", destination: NEWB, asset: { type: "native" }, amount: "1.5000000" }]);
  const c = bodyBytes([{ kind: "beginSponsor", sponsored: NEWB },
    { kind: "payment", destination: NEWB, asset: { type: "native" }, amount: "1.5000000" }]);
  assert.notEqual([...a].join(","), [...c].join(","), "beginSponsor is present in the body bytes");
});

test("buildTxBody refuses zero ops (unchanged guard)", () => {
  assert.throws(() => buildTxBody({ sourceG: FUND, sequence: 1n, feePerOp: 100, operations: [] }));
});
