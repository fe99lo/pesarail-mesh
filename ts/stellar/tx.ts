/**
 * tx.ts — build, sign and submit Stellar transactions. Zero dependencies.
 *
 * Supported operations (the mesh's full execution surface):
 *   payment · createAccount · changeTrust (assets AND pool shares) ·
 *   manageSellOffer · manageBuyOffer · pathPaymentStrictSend ·
 *   pathPaymentStrictReceive · beginSponsoringFutureReserves ·
 *   endSponsoringFutureReserves · liquidityPoolDeposit ·
 *   liquidityPoolWithdraw — every operation optionally carries its own
 *   source account (sponsored activations need it).
 *
 * TransactionV1 envelopes, MEMO_NONE/TEXT, timebounds, network passphrase
 * "Public Global Stellar Network ; September 2015". Envelope bytes are
 * cross-validated in tests against the official SDK decoder + independent
 * signature verification.
 */

import { XdrWriter, writeAsset, AssetSpec, accountIdBytes, b32To32, poolIdBytes, ENVELOPE_TYPE_TX, OP_CREATE_ACCOUNT, OP_PAYMENT, OP_PATH_PAYMENT_STRICT_RECEIVE, OP_MANAGE_SELL_OFFER, OP_CHANGE_TRUST, OP_MANAGE_BUY_OFFER, OP_PATH_PAYMENT_STRICT_SEND, OP_BEGIN_SPONSORING_FUTURE_RESERVES, OP_END_SPONSORING_FUTURE_RESERVES, OP_LIQUIDITY_POOL_DEPOSIT, OP_LIQUIDITY_POOL_WITHDRAW, MEMO_NONE, MEMO_TEXT } from "./xdr";
import { signDetached } from "../wallet-kit/ed25519";
import { encodeGAddress } from "../wallet-kit/strkey";

export const NETWORK_PASSPHRASE = "Public Global Stellar Network ; September 2015";
export const HORIZON = "https://horizon.stellar.org";
export const BASE_FEE_STROOPS = 100;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const d = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return new Uint8Array(d);
}

/** Amount (e.g. "12.5") → int64 stroops. Max 7 decimals — enforced. */
export function toStroops(amount: string | number): bigint {
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`invalid amount: ${amount}`);
  const neg = s.startsWith("-");
  const [i, f = ""] = s.replace("-", "").split(".");
  const frac = (f + "0000000").slice(0, 7);
  const v = BigInt(i) * 10_000_000n + BigInt(frac);
  return neg ? -v : v;
}

/** Optional per-operation source account (sponsored activations). */
type WithSrc = { src?: string };

export type Operation =
  | ({ kind: "payment"; destination: string; asset: AssetSpec; amount: string } & WithSrc)
  | ({ kind: "createAccount"; destination: string; amount: string } & WithSrc)
  | ({ kind: "changeTrust"; asset: AssetSpec; limit: string } & WithSrc)
  | ({ kind: "manageSellOffer"; selling: AssetSpec; buying: AssetSpec; amount: string; price: { n: number; d: number }; offerId: number } & WithSrc)
  | ({ kind: "manageBuyOffer"; buying: AssetSpec; selling: AssetSpec; amount: string; price: { n: number; d: number }; offerId: number } & WithSrc)
  | ({ kind: "pathPaymentStrictSend"; sendAsset: AssetSpec; sendAmount: string; destMin: string; destination: string; destAsset: AssetSpec; destPath: AssetSpec[] } & WithSrc)
  | ({ kind: "pathPaymentStrictReceive"; sendAsset: AssetSpec; sendMax: string; destination: string; destAsset: AssetSpec; destPath: AssetSpec[] } & WithSrc)
  | ({ kind: "beginSponsor"; sponsored: string } & WithSrc)
  | ({ kind: "endSponsor" } & WithSrc)
  | ({ kind: "liquidityPoolDeposit"; poolIdHex: string; maxAmountA: string; maxAmountB: string; minPrice: { n: number; d: number }; maxPrice: { n: number; d: number } } & WithSrc)
  | ({ kind: "liquidityPoolWithdraw"; poolIdHex: string; amount: string; minAmountA: string; minAmountB: string } & WithSrc);

function writeOperation(w: XdrWriter, op: Operation): void {
  // sourceAccount optional — explicit presence word either way (a per-op
  // source is what makes sponsored activations possible: the recipient's
  // trustlines are signed by the sponsor but sourced to the recipient)
  w.uint32(op.src ? 1 : 0);
  if (op.src) w.raw(accountIdBytes(op.src));
  switch (op.kind) {
    case "payment": {
      w.uint32(OP_PAYMENT);
      w.raw(accountIdBytes(op.destination));
      writeAsset(w, op.asset);
      w.int64(toStroops(op.amount));
      break;
    }
    case "createAccount": {
      w.uint32(OP_CREATE_ACCOUNT);
      w.raw(accountIdBytes(op.destination));
      w.int64(toStroops(op.amount));
      break;
    }
    case "changeTrust": {
      w.uint32(OP_CHANGE_TRUST);
      writeAsset(w, op.asset);
      w.int64(toStroops(op.limit));
      break;
    }
    case "manageSellOffer": {
      w.uint32(OP_MANAGE_SELL_OFFER);
      writeAsset(w, op.selling);
      writeAsset(w, op.buying);
      w.int64(toStroops(op.amount));
      w.int32(op.price.n).int32(op.price.d);
      w.int64(BigInt(op.offerId));
      break;
    }
    case "manageBuyOffer": {
      /* PROTOCOL FIX (the historic "buy tx failed" root cause): unlike
       * ManageSellOfferOp, ManageBuyOfferOp carries offerID FIRST —
       * offerID · assetToBuy · assetToSell · amount · price. The old
       * encoder wrote it in sell-offer order, so every in-app resting
       * BUY offer was malformed on the wire and Horizon rejected the
       * transaction before it ever reached the book. Verified against
       * stellar-transaction.x and the independent Python encoder. */
      w.uint32(OP_MANAGE_BUY_OFFER);
      w.int64(BigInt(op.offerId));
      writeAsset(w, op.buying);
      writeAsset(w, op.selling);
      w.int64(toStroops(op.amount));
      w.int32(op.price.n).int32(op.price.d);
      break;
    }
    case "pathPaymentStrictSend": {
      w.uint32(OP_PATH_PAYMENT_STRICT_SEND);
      writeAsset(w, op.sendAsset);
      w.int64(toStroops(op.sendAmount));
      w.raw(accountIdBytes(op.destination));
      writeAsset(w, op.destAsset);
      // destMin is a REQUIRED field of pathPaymentStrictSendOp — a past
      // revision omitted it, shifting every later byte and corrupting the
      // operation (Horizon rejected every strict-send swap). Also the
      // slippage guard: without it a thin book could fill at any price.
      w.int64(toStroops(op.destMin));
      w.uint32(op.destPath.length);
      for (const a of op.destPath) writeAsset(w, a);
      break;
    }
    case "pathPaymentStrictReceive": {
      w.uint32(OP_PATH_PAYMENT_STRICT_RECEIVE);
      writeAsset(w, op.sendAsset);
      w.int64(toStroops(op.sendMax));
      w.raw(accountIdBytes(op.destination));
      writeAsset(w, op.destAsset);
      // destAmount is a REQUIRED field of pathPaymentStrictReceiveOp —
      // omitting it shifts every later byte and corrupts the operation.
      w.int64(toStroops(op.destAmount));
      w.uint32(op.destPath.length);
      for (const a of op.destPath) writeAsset(w, a);
      break;
    }
    case "beginSponsor": {
      w.uint32(OP_BEGIN_SPONSORING_FUTURE_RESERVES);
      w.raw(accountIdBytes(op.sponsored));
      break;
    }
    case "endSponsor": {
      w.uint32(OP_END_SPONSORING_FUTURE_RESERVES);
      break;
    }
    case "liquidityPoolDeposit": {
      // LiquidityPoolDepositOp: PoolID (opaque[32]) · maxAmountA · maxAmountB
      // · minPrice(n,d) · maxPrice(n,d). The price band guards the seed —
      // a deposit at any price the depositor never intended.
      w.uint32(OP_LIQUIDITY_POOL_DEPOSIT);
      w.opaqueFixed(poolIdBytes(op.poolIdHex));
      w.int64(toStroops(op.maxAmountA));
      w.int64(toStroops(op.maxAmountB));
      w.int32(op.minPrice.n).int32(op.minPrice.d);
      w.int32(op.maxPrice.n).int32(op.maxPrice.d);
      break;
    }
    case "liquidityPoolWithdraw": {
      // LiquidityPoolWithdrawOp: PoolID · amount (shares to burn) ·
      // minAmountA · minAmountB — the slippage guard on the way out.
      w.uint32(OP_LIQUIDITY_POOL_WITHDRAW);
      w.opaqueFixed(poolIdBytes(op.poolIdHex));
      w.int64(toStroops(op.amount));
      w.int64(toStroops(op.minAmountA));
      w.int64(toStroops(op.minAmountB));
      break;
    }
  }
}

// XdrWriter lacks int32 — add tiny helper here to keep xdr.ts minimal.
declare module "./xdr" {
  interface XdrWriter {
    int32(v: number): XdrWriter;
  }
}
(XdrWriter.prototype as unknown as { int32: (v: number) => XdrWriter }).int32 = function (this: XdrWriter, v: number): XdrWriter {
  this.uint32(v < 0 ? v >>> 0 : v);
  return this;
};

export interface TxBuildSpec {
  sourceG: string;
  sequence: bigint; // next sequence number (current + 1)
  feePerOp?: number;
  memoText?: string;
  minTime?: bigint;
  maxTime?: bigint;
  operations: Operation[];
}

/** TransactionV1 XDR body (without envelope type). */
export function buildTxBody(spec: TxBuildSpec): Uint8Array {
  if (spec.operations.length === 0) throw new Error("transaction needs at least one operation");
  if (spec.memoText && new TextEncoder().encode(spec.memoText).length > 28) {
    throw new Error("memo text exceeds 28 bytes");
  }
  const w = new XdrWriter();
  // sourceAccount
  w.uint32(0).opaqueFixed(b32To32(spec.sourceG));
  // fee
  w.uint32((spec.feePerOp ?? BASE_FEE_STROOPS) * spec.operations.length);
  // seqNum
  w.uint64(spec.sequence);
  // timeBounds (present)
  w.bool(true).uint64(spec.minTime ?? 0n).uint64(spec.maxTime ?? BigInt(Math.floor(Date.now() / 1000) + 180));
  // memo
  if (spec.memoText) {
    w.uint32(MEMO_TEXT).string(spec.memoText, 28);
  } else {
    w.uint32(MEMO_NONE);
  }
  // operations
  w.uint32(spec.operations.length);
  for (const op of spec.operations) writeOperation(w, op);
  // ext v0
  w.uint32(0);
  return w.finish();
}

/** sha256(networkId || ENVELOPE_TYPE_TX || txBody) — the signature pre-image. */
export async function txHash(spec: TxBuildSpec): Promise<{ hash: Uint8Array; body: Uint8Array }> {
  const body = buildTxBody(spec);
  const netId = await sha256(new TextEncoder().encode(NETWORK_PASSPHRASE));
  const pre = new XdrWriter();
  pre.raw(netId).uint32(ENVELOPE_TYPE_TX).raw(body);
  return { hash: await sha256(pre.finish()), body };
}

/** Full signed envelope (base64) for Horizon submission. */
export async function buildSignedEnvelopeB64(spec: TxBuildSpec, seed32: Uint8Array, publicG: string): Promise<string> {
  const { hash, body } = await txHash(spec);
  const sig = signDetached(hash, seed32);
  const env = new XdrWriter();
  env.uint32(ENVELOPE_TYPE_TX);
  env.raw(body);
  env.uint32(1); // signatures vec
  // hint = last 4 bytes of the public key
  const pub32 = b32To32(publicG);
  env.opaqueFixed(pub32.subarray(28, 32)); // hint: opaque[4] — fixed
  env.opaqueVar(sig); // signature: opaque<64> — VAR (length-prefixed) per Stellar-transaction.x
  // base64
  let s = "";
  for (const b of env.finish()) s += String.fromCharCode(b);
  return btoa(s);
}

export interface SubmitResult {
  ok: boolean;
  hash?: string;
  successful?: boolean;
  error?: string;
  resultXdr?: string;
}

/** Submit to Horizon and shape the result for UI consumption. */
export async function submitEnvelope(b64env: string, horizon = HORIZON): Promise<SubmitResult> {
  const res = await fetch(`${horizon}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "tx=" + encodeURIComponent(b64env),
  });
  const j = (await res.json()) as Record<string, unknown> & {
    hash?: string;
    successful?: boolean;
    title?: string;
    detail?: string;
    extras?: { result_codes?: Record<string, string>; envelope_xdr?: string; result_xdr?: string };
  };
  if (res.ok && (j.successful ?? true)) {
    return { ok: true, hash: j.hash, successful: j.successful ?? true };
  }
  const codes = j.extras?.result_codes ?? {};
  const detail = codes.transaction || j.title || j.detail || `HTTP ${res.status}`;
  return { ok: false, error: detail, resultXdr: j.extras?.result_xdr };
}

/** Fetch the account's current sequence (as BigInt) — next = +1. */
export async function accountSequence(g: string, horizon = HORIZON): Promise<bigint | null> {
  const res = await fetch(`${horizon}/accounts/${g}`);
  if (!res.ok) return null;
  const j = (await res.json()) as { sequence?: string };
  return j.sequence ? BigInt(j.sequence) : null;
}

export { encodeGAddress };
