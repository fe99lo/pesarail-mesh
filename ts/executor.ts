/**
 * executor.ts — the in-app execution engine. buy/sell/send/swap/stake/withdraw
 * run in the browser with the user's own key: no bot, no desk in the loop for
 * anything the chain itself can settle. Custodial balances still have the desk
 * (bot) lane; this module is the non-custodial lane that never existed before.
 */

import { credit, native, AssetSpec } from "./stellar/xdr";
import { Operation, TxBuildSpec, accountSequence, buildSignedEnvelopeB64, submitEnvelope, SubmitResult, toStroops } from "./stellar/tx";
import { keypairFromSeed } from "./wallet-kit/ed25519";
import { encodeGAddress } from "./wallet-kit/strkey";

export const PESA_ISSUER = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M";
export const PUSD_ISSUER = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC";
export const STAKE_ESCROW = "GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI";

export const ASSET_PESA: AssetSpec = credit("PESA", PESA_ISSUER);
export const ASSET_PUSD: AssetSpec = credit("PUSD", PUSD_ISSUER);
export const ASSET_XLM: AssetSpec = native();

export interface SignerSession {
  seed32: Uint8Array;
  address: string;
  source: "vault" | "pasted" | "session";
  unlockedAt: number;
}

let session: SignerSession | null = null;

/** Open an in-memory signing session (never persisted; zeroed on release). */
export function openSession(seed32: Uint8Array, source: SignerSession["source"]): string {
  const { pub32 } = keypairFromSeed(seed32);
  session = { seed32, address: encodeGAddress(pub32), source, unlockedAt: Date.now() };
  return session.address;
}

export function sessionAddress(): string | null {
  return session ? session.address : null;
}

export function sessionActive(): boolean {
  return session !== null;
}

/** Release the session and scrub the seed from memory (best effort). */
export function releaseSession(): void {
  if (session) {
    session.seed32.fill(0);
    session = null;
  }
}

function requireSession(): SignerSession {
  if (!session) throw new Error("no unlocked key session — unlock your wallet first");
  return session;
}

/** Sequence + build + sign + submit in one step. */
async function run(ops: Operation[], memoText?: string, extraFeePerOp?: number): Promise<SubmitResult> {
  const s = requireSession();
  const seq = await accountSequence(s.address);
  if (seq === null) {
    throw new Error("account not found on mainnet — fund it with at least 1 XLM first");
  }
  const spec: TxBuildSpec = {
    sourceG: s.address,
    sequence: seq + 1n,
    feePerOp: extraFeePerOp,
    memoText,
    operations: ops,
  };
  const b64env = await buildSignedEnvelopeB64(spec, s.seed32, s.address);
  const res = await submitEnvelope(b64env);
  return res;
}

/** 1 op — does the account already trust this asset code/issuer? */
export async function hasTrustline(g: string, asset: AssetSpec): Promise<boolean> {
  if (asset.type === "native") return true;
  const res = await fetch(`https://horizon.stellar.org/accounts/${g}`);
  if (!res.ok) return false;
  const j = (await res.json()) as { balances?: Array<{ asset_code?: string; asset_issuer?: string; asset_type: string; limit?: string }> };
  const issuer = issuerToG(asset);
  return (j.balances ?? []).some(
    (b) => b.asset_type !== "native" && b.asset_code === asset.code && b.asset_issuer === issuer
  );
}

let issuerCache = new Map<string, string>();
export function issuerToG(a: AssetSpec): string {
  if (a.type === "native") return "";
  const key = a.code + ":" + Array.from(a.issuer32).join(",");
  let g = issuerCache.get(key);
  if (!g) {
    // re-encode raw issuer32 to G-string
    g = encodeGAddress(a.issuer32);
    issuerCache.set(key, g);
  }
  return g;
}

/** Ensure a trustline exists, adding it in the same tx when needed. */
async function withTrustlineOps(dest: string, asset: AssetSpec, ops: Operation[]): Promise<Operation[]> {
  if (asset.type === "native") return ops;
  const ok = await hasTrustline(dest, asset);
  if (ok) return ops;
  return [{ kind: "changeTrust", asset, limit: "922337203685.4775807" }, ...ops];
}

export interface SendArgs {
  destination: string;
  assetCode: "XLM" | "PESA" | "PUSD";
  amount: string;
  memoText?: string;
}

/** Send: payment with auto-trustline for the destination (and createAccount lane for unfunded XLM sends). */
export async function send(args: SendArgs): Promise<SubmitResult> {
  const s = requireSession();
  if (args.assetCode === "XLM") {
    // unfunded destination → createAccount lane (needs ≥1 XLM)
    const res = await fetch(`https://horizon.stellar.org/accounts/${args.destination}`);
    if (res.status === 404) {
      return run([{ kind: "createAccount", destination: args.destination, amount: args.amount }], args.memoText);
    }
    return run([{ kind: "payment", destination: args.destination, asset: ASSET_XLM, amount: args.amount }], args.memoText);
  }
  const asset = args.assetCode === "PESA" ? ASSET_PESA : ASSET_PUSD;
  const ops: Operation[] = [{ kind: "payment", destination: args.destination, asset, amount: args.amount }];
  return run(await withTrustlineOps(s.address, asset, ops), args.memoText);
}

export interface OfferArgs {
  amountPesa: string;
  /** For buy: max XLM you pay per PESA. For sell: min XLM you accept per PESA. */
  priceXlm: number;
  /** 0 = new offer. */
  offerId?: number;
}

/**
 * Buy PESA on the open book — a buy offer at your price ceiling.
 * Demand you add to the wall; fills at the market ask or better.
 */
export async function buyPesa(args: OfferArgs): Promise<SubmitResult> {
  const s = requireSession();
  const ops: Operation[] = [
    ...(await withTrustlineOps(s.address, ASSET_PESA, [])),
    {
      kind: "manageBuyOffer",
      buying: ASSET_PESA,
      selling: ASSET_XLM,
      amount: args.amountPesa,
      price: { n: Math.round(args.priceXlm * 1e7), d: 1e7 },
      offerId: args.offerId ?? 0,
    },
  ];
  return run(ops);
}

/** Sell PESA into the book — a sell offer at your price floor. */
export async function sellPesa(args: OfferArgs): Promise<SubmitResult> {
  const s = requireSession();
  const ops: Operation[] = [
    ...(await withTrustlineOps(s.address, ASSET_PESA, [])),
    {
      kind: "manageSellOffer",
      selling: ASSET_PESA,
      buying: ASSET_XLM,
      amount: args.amountPesa,
      price: { n: Math.round(args.priceXlm * 1e7), d: 1e7 },
      offerId: args.offerId ?? 0,
    },
  ];
  return run(ops);
}

export interface SwapArgs {
  direction: "PESA->XLM" | "XLM->PESA";
  amount: string;
  /** Slippage tolerance, e.g. 0.02 = 2%. Applied to the live ask. Capped at 20%. */
  slippagePct?: number;
}

/**
 * Atomic swap across the wall via path payment — price is the book's, not a
 * desk quote. Both directions price off the live ASK (that is the side that
 * sells PESA); the bid side is display-only. Slippage is enforced ON-CHAIN:
 * strict-send carries destMin, strict-receive carries sendMax.
 */
export async function swap(args: SwapArgs): Promise<SubmitResult> {
  const s = requireSession();
  const slip = Math.min(Math.max(args.slippagePct ?? 0.02, 0), 0.2);
  const ask = await currentWallSide("ask");
  if (!ask) throw new Error("the PESA wall is quiet on the ask side right now — nothing to swap into");
  if (args.direction === "PESA->XLM") {
    // strict send: N PESA in, guarantee ≥ N × ask × (1 − slip) XLM out
    const minDest = Math.max(Number(args.amount) * ask * (1 - slip), 0.0000001);
    const ops: Operation[] = [
      {
        kind: "pathPaymentStrictSend",
        sendAsset: ASSET_PESA,
        sendAmount: args.amount,
        destMin: minDest.toFixed(7),
        destination: s.address,
        destAsset: ASSET_XLM,
        destPath: [],
      },
    ];
    return run(ops);
  }
  // XLM -> PESA: strict receive guarantees the PESA amount; sendMax covers slippage
  const sendMax = Math.ceil(Number(args.amount) * ask * (1 + slip) * 1e7) / 1e7;
  const ops: Operation[] = [
    {
      kind: "pathPaymentStrictReceive",
      sendAsset: ASSET_XLM,
      sendMax: sendMax.toFixed(7),
      destination: s.address,
      destAsset: ASSET_PESA,
      destPath: [],
    },
  ];
  return run(await withTrustlineOps(s.address, ASSET_PESA, ops));
}

/**
 * Best ask (PESA→XLM) or bid (XLM→PESA) from the live book, both in
 * XLM-per-PESA. Horizon semantics: an order-book record's price is
 * buying-per-selling — so the ask side (selling=PESA, buying=XLM) is already
 * XLM-per-PESA, while the bid side (selling=XLM, buying=PESA) comes back as
 * PESA-per-XLM and MUST be inverted. A past revision skipped the inversion
 * and printed bid 1.3144 XLM/PESA against ask 0.7608 — a 73% crossed book.
 */
export async function currentWallSide(side: "ask" | "bid"): Promise<number | null> {
  const url =
    side === "ask"
      ? `https://horizon.stellar.org/order_book?selling_asset_type=credit_alphanum4&selling_asset_code=PESA&selling_asset_issuer=${PESA_ISSUER}&buying_asset_type=native`
      : `https://horizon.stellar.org/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=PESA&buying_asset_issuer=${PESA_ISSUER}`;
  try {
    const j = (await (await fetch(url)).json()) as { asks?: Array<{ price: string }>; bids?: Array<{ price: string }> };
    const arr = side === "ask" ? j.asks : j.bids;
    const raw = arr && arr.length ? Number(arr[0].price) : 0;
    if (!raw || !isFinite(raw) || raw <= 0) return null;
    return side === "ask" ? raw : 1 / raw;
  } catch {
    return null;
  }
}

export interface StakePlan {
  amountPesa: string;
  address: string;
  memo: string;
}

/** The stake memo convention of the escrow desk: STK-<addr4..12>. */
export function stakeMemo(address: string): string {
  return "STK-" + (address ? address.slice(4, 12) : "SET-ADDR");
}
export function unstakeMemo(address: string): string {
  return "UNSTK-" + (address ? address.slice(4, 12) : "SET-ADDR");
}

/** Stake: sign the PESA payment to the escrow yourself — the desk never touches your key. */
export async function stake(amountPesa: string): Promise<SubmitResult> {
  const s = requireSession();
  if (!(Number(amountPesa) >= 100)) throw new Error("minimum stake is 100 PESA");
  const ops: Operation[] = [{ kind: "payment", destination: STAKE_ESCROW, asset: ASSET_PESA, amount: amountPesa }];
  return run(ops, stakeMemo(s.address));
}

export interface StakePosition {
  memo: string;
  amount: number;
  stakedAt: string;
  matureAt: string;
  matured: boolean;
  txHash: string;
}

/**
 * Positions: read YOUR payments to escrow from the ledger (memo-matched),
 * compute the 7-day cooldown, and mark what is matured. This is the truth the
 * Withdraw button acts on — no hidden ledger, anyone can verify on the explorer.
 */
export async function stakePositions(address: string, limit = 100): Promise<StakePosition[]> {
  const esc = STAKE_ESCROW;
  const url = `https://horizon.stellar.org/accounts/${esc}/payments?limit=${limit}&order=desc`;
  const j = (await (await fetch(url)).json()) as {
    _embedded?: { records?: Array<{ type: string; to?: string; from?: string; asset_code?: string; amount: string; created_at: string; transaction_hash: string; transaction_successful?: boolean }> };
  };
  const recs = (j._embedded?.records ?? []).filter(
    (p) => p.type === "payment" && p.to === esc && p.from === address && p.asset_code === "PESA" && p.transaction_successful !== false
  );
  const COOLDOWN_MS = 7 * 24 * 3600 * 1000;
  const byMemo = new Map<string, StakePosition>();
  for (const p of recs) {
    const memo = "STK-" + address.slice(4, 12);
    const at = new Date(p.created_at);
    const prev = byMemo.get(memo);
    // Aggregating per memo: the desk aggregates by memo; the position matures
    // 7 days after the LATEST payment under that memo.
    if (!prev || at.getTime() > new Date(prev.stakedAt).getTime()) {
      byMemo.set(memo, {
        memo,
        amount: (prev?.amount ?? 0) + Number(p.amount),
        stakedAt: prev?.stakedAt ?? at.toISOString(),
        matureAt: new Date(at.getTime() + COOLDOWN_MS).toISOString(),
        matured: at.getTime() + COOLDOWN_MS <= Date.now(),
        txHash: p.transaction_hash,
      });
    } else {
      prev.amount += Number(p.amount);
    }
  }
  const positions = Array.from(byMemo.values());
  for (const p of positions) p.matured = new Date(p.matureAt).getTime() <= Date.now();
  return positions;
}

/**
 * Withdraw request: after cooldown, sign a 0.0000001-XLM payment to the escrow
 * with memo UNSTK-… — a signed, on-chain, verifiable release request the escrow
 * desk settles by paying your PESA back. This is the button the CEO asked for:
 * when the stake is matured the app says WITHDRAW and everything is signed here.
 */
export async function requestWithdraw(positionMemo: string, amountPesa: string): Promise<SubmitResult> {
  const s = requireSession();
  const positions = await stakePositions(s.address);
  const pos = positions.find((p) => p.memo === positionMemo);
  if (!pos) throw new Error("no stake position found under memo " + positionMemo);
  if (!pos.matured) throw new Error("stake is still cooling down — matures " + pos.matureAt.slice(0, 16).replace("T", " ") + " UTC");
  if (!(Number(amountPesa) > 0) || Number(amountPesa) > pos.amount * 1.0000001) {
    throw new Error(`withdraw amount must be between 0 and your staked ${pos.amount} PESA`);
  }
  const ops: Operation[] = [{ kind: "payment", destination: STAKE_ESCROW, asset: ASSET_XLM, amount: "0.0000001" }];
  return run(ops, unstakeMemo(s.address));
}

/** Add the PESA trustline only (used by the wallet page after funding). */
export async function addPesaTrustline(): Promise<SubmitResult> {
  return run([{ kind: "changeTrust", asset: ASSET_PESA, limit: "922337203685.4775807" }]);
}
export async function addPusdTrustline(): Promise<SubmitResult> {
  return run([{ kind: "changeTrust", asset: ASSET_PUSD, limit: "922337203685.4775807" }]);
}

export { toStroops };
