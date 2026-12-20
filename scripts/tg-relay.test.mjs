/**
 * Unit tests for the mesh Telegram relay (no network).
 * Run: node --test scripts/tg-relay.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCommand, validStrkeyG, Registry, esc, fmt, usdOf,
  balancesText, pricesText, marketText, historyText, statsText, attestationText,
  welcomeText, menuText, VAULT_MANUAL, SCREENS, mainKeyboard, actionKeyboard, screenUrl,
  newClaimCode, newClaimId, buildClaimFile, stripEnvelopeForDelivery, gatewayHelpText,
  createWalletPrompt, createWalletResultText, createWalletKeyboard, walletRecord,
  cctpHelpText, newIntentId, cctpIntentRecord, COMMANDS,
  buildReplySync, buildReplyLive, routeCommand,
} from "./tg-relay.mjs";

const G1 = "GCGEH2GSQU7APPLAR7L2XZPBQDWMB4JNWM2747MYIGO5OGR6P5BR7M7M"; // PESA issuer (valid strkey)
const G2 = "GBP6BIB757PENS2W5H7DLTRQGPONV2LLU46TXDMVUYAYSK2IQ4OBFPZC"; // pUSD issuer (valid strkey)
const ESCROW = "GA5IDSPHTSW6LUX2CUWF5OI4ZDMQJANEYBILSMI5HMRHTFJSDSBSVOXI"; // stake escrow (valid strkey)

const prices = {
  map: new Map([
    ["XLM", { symbol: "XLM", usd: 0.1185, kes: 15.44 }],
    ["PESA", { symbol: "PESA", usd: 0.090129, kes: 11.7436, basis: { cleanTrades: 15, wallAskXlm: 0.76079, wallAskDepthPesa: 13620.768834 } }],
    ["PUSD", { symbol: "PUSD", usd: 1.0, kes: 130.2988 }],
    ["USDC", { symbol: "USDC", usd: 0.999543, kes: 130.2393 }],
  ]),
  kesPerUsd: 130.298801,
  updatedAt: "2026-12-17T10:34:44Z",
};

/* ---------- command parsing ---------- */
test("parseCommand: basic command", () => {
  assert.deepEqual(parseCommand("/start"), { cmd: "start", arg: "" });
});
test("parseCommand: command with argument", () => {
  assert.deepEqual(parseCommand("/buy 250"), { cmd: "buy", arg: "250" });
});
test("parseCommand: group-command form /buy@Pesarailbot", () => {
  assert.deepEqual(parseCommand("/link@Pesarailbot  " + G1), { cmd: "link", arg: G1 });
});
test("parseCommand: case-insensitive + whitespace arg", () => {
  assert.equal(parseCommand("/BALANCE   " + G1).cmd, "balance");
});
test("parseCommand: non-commands return null", () => {
  assert.equal(parseCommand("hello there"), null);
  assert.equal(parseCommand("/"), null);
  assert.equal(parseCommand(""), null);
  assert.equal(parseCommand(null), null);
});

/* ---------- strkey validation ---------- */
test("validStrkeyG: accepts real issuer addresses", () => {
  assert.equal(validStrkeyG(G1), true);
  assert.equal(validStrkeyG(G2), true);
  assert.equal(validStrkeyG(ESCROW), true);
});
test("validStrkeyG: rejects corrupted checksum / length / alphabet", () => {
  const bad1 = "G" + G1.slice(1, 55) + (G1[55] === "M" ? "N" : "M"); // checksum flip
  assert.equal(validStrkeyG(bad1), false);
  assert.equal(validStrkeyG(G1.slice(0, 55)), false);
  assert.equal(validStrkeyG("1" + G1.slice(1)), false);
  assert.equal(validStrkeyG(""), false);
  assert.equal(validStrkeyG(null), false);
});

/* ---------- registry: uniqueness per node ---------- */
test("registry: link + whoami round-trip", () => {
  const r = new Registry();
  const res = r.link("100", G1);
  assert.equal(res.ok, true);
  assert.equal(r.addressFor("100"), G1);
  assert.equal(r.chatFor(G1), "100");
});
test("registry: same address to a second chat is refused (uniqueness per node)", () => {
  const r = new Registry([ { chat: "100", address: G1 } ]);
  const res = r.link("200", G1);
  assert.equal(res.ok, false);
  assert.match(res.message, /already linked to another chat/);
  assert.equal(r.addressFor("200"), null);
});
test("registry: same chat may switch its own address", () => {
  const r = new Registry([ { chat: "100", address: G1 } ]);
  const res = r.link("100", G2);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.match(res.message, /Switched this chat/);
});
test("registry: relinking the same address is a no-op change", () => {
  const r = new Registry([ { chat: "100", address: G1 } ]);
  const res = r.link("100", G1);
  assert.equal(res.changed, false);
});
test("registry: invalid key refused", () => {
  const r = new Registry();
  const res = r.link("100", "GNOT-A-REAL-KEY");
  assert.equal(res.ok, false);
  assert.match(res.message, /not a valid Stellar public key/);
});
test("registry: unlink + serialization round-trip", () => {
  const r = new Registry([ { chat: "100", address: G1 }, { chat: "200", address: G2 } ]);
  const res = r.unlink("100");
  assert.equal(res.changed, true);
  const rebuilt = new Registry(r.toLinks());
  assert.equal(rebuilt.addressFor("100"), null);
  assert.equal(rebuilt.addressFor("200"), G2);
});
test("registry: link with no access code / PIN — recognition by address alone", () => {
  const r = new Registry([ { chat: "42", address: G1 } ]);
  const reply = welcomeText("", r.addressFor("42"));
  assert.match(reply, /recognized by your address alone/);
  assert.match(reply, /No access code, no PIN needed/);
});

/* ---------- keyboards: every answer opens the app ---------- */
test("keyboard: web_app buttons point at miniapp screens", () => {
  const kb = mainKeyboard();
  const first = kb.inline_keyboard[0][0];
  assert.equal(first.web_app.url, screenUrl("home"));
  assert.match(first.web_app.url, /^https:\/\/rectangle\.co\.ke\/miniapp\/\?screen=/);
});
test("keyboard: action keyboard carries the in-app CTA for each screen", () => {
  for (const [cmd, screen] of [["buy", "buy"], ["sell", "sell"], ["send", "send"], ["swap", "swap"], ["stake", "stake"], ["withdraw", "stake"], ["trade", "market"]]) {
    const kb = actionKeyboard(screen);
    assert.equal(kb.inline_keyboard[0][0].web_app.url, screenUrl(screen), `screen for /${cmd}`);
  }
});
test("SCREENS mapping covers every execution command", () => {
  for (const c of ["buy", "sell", "send", "swap", "stake", "withdraw", "unstake", "trade", "market", "mywallet", "app"]) {
    assert.ok(SCREENS[c], `missing screen for ${c}`);
  }
});

/* ---------- balances with USD ---------- */
test("balancesText: shows USD + KES under every asset", () => {
  const acc = { balances: [
    { asset_type: "native", balance: "12.5000000" },
    { asset_type: "credit_alphanum12", asset_code: "PESA", balance: "1000" },
    { asset_type: "credit_alphanum4", asset_code: "PUSD", balance: "50" },
  ]};
  const t = balancesText(prices, G1, acc);
  assert.match(t, /XLM: 12\.5000000\s+≈ \$1\.48/);
  assert.match(t, /PESA: 1,000\.00\s+≈ \$90\.13 · KSh 11,743\.70/);
  assert.match(t, /PUSD: 50\.00\s+≈ \$50\.00 · KSh 6,514\.94/);
  assert.match(t, /Portfolio value: ≈ \$141\.61/);
  assert.match(t, /never FDV/);
});
test("usdOf: zero amounts and missing symbols are safe", () => {
  assert.equal(usdOf(prices, "PESA", 0), 0);
  assert.equal(usdOf(prices, "NOPE", 5), 0);
  assert.ok(Math.abs(usdOf(prices, "PESA", 100) - 9.0129) < 1e-9);
});

/* ---------- data texts ---------- */
test("pricesText: PESA basis line explains executed-trades pricing", () => {
  const t = pricesText(prices);
  assert.match(t, /PESA: \$0\.0901 · KSh 11\.74/);
  assert.match(t, /15 clean trades, wall ask 0\.76079 XLM/);
  assert.match(t, /never FDV/);
});
test("marketText: wall + PUSD window", () => {
  const t = marketText(prices);
  assert.match(t, /best ask\): 0\.760790 XLM/);
  assert.match(t, /13,620\.77 PESA deep/);
  assert.match(t, /PUSD window: \$1\.00/);
});
test("historyText: payment rows with explorer links", () => {
  const t = historyText([
    { type: "payment", amount: "5.0000000", asset_type: "native", created_at: "2026-12-17T10:00:00Z", transaction_hash: "abc123" },
    { type: "create_account", starting_balance: "2.5", created_at: "2026-12-16T09:00:00Z", transaction_hash: "def456" },
  ]);
  assert.match(t, /payment 5\.0000000 XLM/);
  assert.match(t, /account funded 2\.5000000 XLM/);
  assert.match(t, /https:\/\/stellar\.expert\/explorer\/public\/tx\/abc123/);
});
test("historyText: empty is graceful", () => {
  assert.match(historyText([]), /No recent on-chain activity/);
  assert.match(historyText(null), /No recent on-chain activity/);
});
test("statsText: supply, cover ratio, fixed PESA supply", () => {
  const t = statsText(prices, { seq: "12", chainVerified: true, metrics: { supplyLedger: 7892176.04, supplyChain: 7694549.77, fiatBackingUsd: 7865470.52, coverageChainPct: 102.5, coverageAllSourcesPct: 99.66 } });
  assert.match(t, /7,892,176\.04 \(ledger\)/);
  assert.match(t, /7,694,549\.77/);
  assert.match(t, /102\.5% chain cover/);
  assert.match(t, /99\.66% all sources/);
  assert.match(t, /100,000,000 — fixed/);
});
test("attestationText: period + backing", () => {
  const t = attestationText({ seq: "12", period: "2026-W51", chainVerified: "true", publishedAt: "2026-12-17T10:00:00Z", metrics: { fiatBackingUsd: 7865470.52, supplyChain: 7694549.77, supplyLedger: 7892176.04, coverageChainPct: 102.5 } });
  assert.match(t, /seq 12 · period 2026-W51/);
  assert.match(t, /7,865,470\.52/);
  assert.match(t, /7,694,549\.77/);
  assert.match(t, /coverage: 102\.5%/);
});

/* ---------- welcome + vault manual ---------- */
test("welcomeText: unlinked variant invites the original address", () => {
  const t = welcomeText("Ada", null);
  assert.match(t, /Welcome, Ada/);
  assert.match(t, /ORIGINAL address/);
});
test("vault manual: optional, steps, backups, recovery", () => {
  assert.match(VAULT_MANUAL, /OPTIONAL/);
  assert.match(VAULT_MANUAL, /no vault, no PIN, no access code required/);
  assert.match(VAULT_MANUAL, /Create PIN vault here/);
  assert.match(VAULT_MANUAL, /Download backup file/);
  assert.match(VAULT_MANUAL, /Google Drive/);
  assert.match(VAULT_MANUAL, /ORIGINAL wallet/);
});
test("welcomeText escapes display names (HTML injection)", () => {
  const t = welcomeText("<b>evil</b>", null);
  assert.match(t, /&lt;b&gt;evil&lt;\/b&gt;/);
});

/* ---------- formatting ---------- */
test("esc escapes HTML", () => {
  assert.equal(esc("a<b>&"), "a&lt;b&gt;&amp;");
});
test("fmt handles junk gracefully", () => {
  assert.equal(fmt(Number.NaN), "—");
  assert.equal(fmt("x"), "—");
  assert.equal(fmt(1234.5), "1,234.50");
});

/* ---------- the SPECIAL GATEWAY helpers ---------- */
test("gateway claim code: 8 chars, unambiguous alphabet only", () => {
  for (let i = 0; i < 200; i++) {
    const c = newClaimCode();
    assert.equal(c.length, 8);
    assert.match(c, /^[2-9A-HJ-NP-Z]{8}$/);
    assert.equal(/[0O1IL]/.test(c), false, "no ambiguous chars");
  }
});
test("gateway claim id: 16 hex chars, unique across draws", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const id = newClaimId();
    assert.match(id, /^[a-f0-9]{16}$/);
    seen.add(id);
  }
  assert.equal(seen.size, 200);
});
test("claim file: REQUESTED state carries chat+address, never a code", () => {
  const raw = buildClaimFile("424242", G1, "ab12cd34ef567890", "2026-12-18T10:00:00Z");
  const j = JSON.parse(raw);
  assert.equal(j.schema, "mesh.gateway.claim/v1");
  assert.equal(j.status, "REQUESTED");
  assert.equal(j.chat, "424242");
  assert.equal(j.address, G1);
  assert.equal(j.claimId, "ab12cd34ef567890");
  // the claim code VALUE must never be written into the claim file
  assert.equal(raw.includes("7XK2M9QP"), false);
  assert.equal(raw.includes('"code"'), false);
});
test("stripEnvelopeForDelivery: removes all envelope fields, marks DELIVERED", () => {
  const claim = { v: 1, kdf: "PBKDF2-SHA256", iter: 310000, salt: "s", iv: "i", ct: "c", check: "k", address: G1, createdAt: "t", schema: "mesh.gateway.claim/v1", claimId: "x", chat: "1", status: "SEALED" };
  const out = stripEnvelopeForDelivery(claim);
  assert.equal(out.status, "DELIVERED");
  assert.equal(out.envelopeStripped, true);
  for (const f of ["salt", "iv", "ct", "check"]) assert.equal(f in out, false);
  assert.equal(out.address, G1);
});
test("gatewayHelpText: guides unlinked chats to /link first", () => {
  const t = gatewayHelpText(null);
  assert.match(t, /\/link GXXXX/);
  const t2 = gatewayHelpText(G1);
  assert.match(t2, /GCGEH2GSQU7A/);
});
test("historyText labels swaps, trades and trustlines with explorer links", () => {
  const recs = [
    { type: "payment", amount: "12.5", asset_type: "credit_alphanum4", asset_code: "PESA", created_at: "2026-12-18T09:00:00Z", transaction_hash: "abc123" },
    { type: "path_payment_strict_send", amount: "3.2", asset_type: "native", created_at: "2026-12-18T08:00:00Z", transaction_hash: "def456" },
    { type: "manage_sell_offer", asset_code: "PESA", created_at: "2026-12-18T07:00:00Z", transaction_hash: "ghi789" },
    { type: "change_trust", asset_code: "PUSD", limit: "922337203685.4775807", created_at: "2026-12-18T06:00:00Z", transaction_hash: "jkl012" },
  ];
  const t = historyText(recs);
  assert.match(t, /payment 12\.5000000 PESA/);
  assert.match(t, /swap \(path payment\) 3\.2000000 XLM/);
  assert.match(t, /trade — order on the book \(PESA\)/);
  assert.match(t, /trustline PUSD \(max\)/);
  assert.match(t, /https:\/\/stellar\.expert\/explorer\/public\/tx\/abc123/);
  assert.match(t, /every operation, linked to its exact explorer page/);
});
test("VAULT_MANUAL now leads desk-era users to the Special Gateway", () => {
  assert.match(VAULT_MANUAL, /SPECIAL GATEWAY door/);
  assert.match(VAULT_MANUAL, /\/gateway/);
  assert.match(VAULT_MANUAL, /YOUR ORIGINAL ADDRESS/);
});

/* ---------- the ROUTER: static → live → honest unknown ------------------- */
/* Regression for the reported bug: "/gateway → That command is not one of
 * mine yet". The old dispatch was `buildReplySync(ctx) || buildReplyLive(ctx)`
 * with a static default — the live lane (/balance /history /stats
 * /attestation /bridge /gateway) was unreachable dead code forever. */

const bareCtx = (cmd, arg = "") => ({
  cmd, arg, chat: "424242",
  username: "tester", displayName: "Tester",
  registry: new Registry(),
  prices: { map: new Map(), kesPerUsd: 0, updatedAt: "" },
});

const LIVE_COMMANDS = ["balance", "history", "stats", "attestation", "bridge", "gateway", "cctp"];

test("router: the static lane hands every live command through (returns null)", () => {
  for (const c of LIVE_COMMANDS) {
    assert.equal(buildReplySync(bareCtx(c)), null, `/${c} must fall through to the live lane`);
  }
});

test("router: /gateway reaches its real handler — the Special Gateway lane answers", async () => {
  const reply = await routeCommand(bareCtx("gateway"));
  // With GATEWAY_PAT set the lane arms the claim; without it the handler
  // answers honestly ("not armed"). Either way the point is proven: /gateway
  // is NO LONGER swallowed by the "not one of mine yet" dead end.
  assert.match(reply.text, /gateway/i);
  assert.doesNotMatch(reply.text, /not one of mine yet/);
});

test("router: static commands still answer (menu is the full list)", async () => {
  const reply = await routeCommand(bareCtx("menu"));
  assert.match(reply.text, /Welcome/);
  assert.match(reply.text, /\/gateway/); // the list advertises the Special Login
  assert.match(reply.text, /\/vault/);
  const buy = await routeCommand(bareCtx("buy"));
  assert.match(buy.text, /Buy PESA/);
});

test("router: unknown commands still get the honest /menu answer", async () => {
  const reply = await routeCommand(bareCtx("nosuchcmd"));
  assert.match(reply.text, /not one of mine yet/);
  assert.match(reply.text, /\/menu/);
  assert.ok(reply.keyboard, "unknown-command answer carries the main keyboard");
});

test("router: /menu is THE FULL LIST — every registered command appears", async () => {
  const reply = await routeCommand(bareCtx("menu"));
  for (const c of COMMANDS) {
    assert.match(reply.text, new RegExp(`/${c.command}`), `/menu must advertise /${c.command}`);
  }
  // the old bug: /menu was the welcome text, which omitted half the registry
  assert.match(reply.text, /EVERYTHING I ANSWER/);
  const help = await routeCommand(bareCtx("help"));
  assert.equal(help.text, reply.text, "/help carries the same full list");
});

/* ---------- CREATE A WALLET (tap customers where they already are) -------- */
test("createwallet: prompt + confirm keyboard, warns when chat already linked", async () => {
  const reply = buildReplySync(bareCtx("createwallet"));
  assert.match(reply.text, /CREATE A WALLET/);
  const data = reply.keyboard.inline_keyboard.map(r => r[0].callback_data);
  assert.deepEqual(data, ["cw:go", "cw:no"], "creation is a two-step confirm");
  const linked = new Registry([{ chat: "424242", address: G1 }]);
  const ctx2 = { ...bareCtx("createwallet"), registry: linked };
  const reply2 = buildReplySync(ctx2);
  assert.match(reply2.text, /already linked/, "warns before overwriting an identity");
});

test("createwallet result: shows address, 24 words, S key — and the registry never sees the secret", () => {
  // a synthetic kit-shaped wallet (the real derivation is tested in stellar-keys)
  const words = Array.from({ length: 24 }, (_, i) => ["abandon","ability","able","about","above","absent","absorb","abstract","absurd","abuse","access","accident","account","accuse","achieve","acid","acoustic","acquire","across","act","action","actor","actress"][i % 23]);
  const w = { address: G1, secret: "S" + G1.slice(1), mnemonic: words.join(" ") };
  const t = createWalletResultText(w);
  assert.match(t, new RegExp(G1));
  assert.match(t, /shown ONCE/);
  assert.match(t, /DELETE this message/, "the show-once discipline is explicit");
  // the public record must never carry the secret or the words
  const rec = walletRecord(null, "424242", G1, "tg-createwallet", "2026-12-20T00:00:00Z");
  const raw = JSON.stringify(rec);
  assert.equal(raw.includes(w.secret), false);
  assert.equal(raw.includes("mnemonic"), false);
  assert.equal(raw.includes(w.mnemonic), false);
  assert.match(raw, /"source":"tg-createwallet"/);
  // append-only shape
  const rec2 = walletRecord(rec, "777", G2, "tg-createwallet", "2026-12-20T01:00:00Z");
  assert.equal(rec2.wallets.length, 2);
  assert.equal(rec2.wallets[0].address, G1);
});

test("createwallet: /create and /newwallet aliases share the same prompt", () => {
  const a = buildReplySync(bareCtx("create")).text;
  const b = buildReplySync(bareCtx("newwallet")).text;
  const c = buildReplySync(bareCtx("createwallet")).text;
  assert.equal(a, c); assert.equal(b, c);
});

/* ---------- THE ARC CCTP LEG ---------------------------------------------- */
test("cctp help: names Circle's native issuer, both routes, no key needed", () => {
  const t = cctpHelpText(G1);
  assert.match(t, /GA5ZSE/);
  assert.match(t, /Route A/);
  assert.match(t, /Route B/);
  assert.match(t, /custody stays yours/);
  assert.match(t, new RegExp(G1.slice(0, 12)));
});

test("cctp intent ids are unique and tracker files never carry a claim code", () => {
  const ids = new Set();
  for (let i = 0; i < 100; i++) ids.add(newIntentId());
  assert.equal(ids.size, 100);
  const nowIso = new Date().toISOString();
  const intent = { id: newIntentId(), chat: "1", address: G1, sourceChain: "ARC", amountUsdc: null, arcTxHash: null, status: "AWAITING_PROOF", attestationStatus: null, creditedTx: null, creditedAmount: null, notes: [], createdAt: nowIso, updatedAt: nowIso };
  const raw = JSON.stringify(cctpIntentRecord({ intents: [] }, intent));
  assert.equal(raw.includes("code"), false);
  assert.match(raw, /mesh\.cctp\.intents\/v1/);
  // a second intent with the same id replaces the first (no duplicates)
  const out = cctpIntentRecord({ intents: [intent] }, { ...intent, status: "CREDITED" });
  assert.equal(out.intents.length, 1);
  assert.equal(out.intents[0].status, "CREDITED");
});

test("router: /cctp reaches its live handler (never the dead-end fallback)", async () => {
  const reply = await routeCommand(bareCtx("cctp"));
  // unlinked chat → guidance, not "not one of mine yet"
  assert.match(reply.text, /link GXXXX|\/link/);
  assert.doesNotMatch(reply.text, /not one of mine yet/);
});

test("router: EVERY registered COMMAND has a handler (static, live, or alias)", async () => {
  // Derived straight from the COMMANDS registry — the test can never drift
  // from what setMyCommands advertises (the CEO-facing /menu list).
  const registered = COMMANDS.map(c => c.command);
  const staticOwned = ["start", "star", "help", "menu", "app", "miniapp", "createwallet",
    "create", "newwallet", "buy",
    "sell", "trade", "send", "swap", "mcap", "cexit", "stake", "withdraw", "unstake", "mywallet",
    "prices", "market", "vault", "link", "unlink", "whoami", "id"];
  for (const c of registered) {
    if (LIVE_COMMANDS.includes(c)) {
      assert.equal(buildReplySync(bareCtx(c)), null, `/${c} is a live command`);
      assert.equal(typeof buildReplyLive, "function");
    } else {
      assert.notEqual(buildReplySync(bareCtx(c)), null, `/${c} must have a static handler`);
    }
    assert.ok(staticOwned.includes(c) || LIVE_COMMANDS.includes(c), `/${c} unhandled`);
  }
});
