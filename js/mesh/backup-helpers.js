/**
 * backup-helpers.js — browser-hardened backup doors for the wallet pages.
 *
 * THE BUG THIS FIXES: the Gmail backup "fails to call its function well" on
 * real devices. Root causes, all handled here:
 *   1. navigator.clipboard is undefined in the Telegram in-app browser and on
 *      non-secure origins → backupCopy threw a raw TypeError instead of a
 *      helpful message;
 *   2. window.open / anchor-click popups are BLOCKED inside Telegram's webview
 *      → the Gmail compose URL never opened and the caller had no way to know
 *      which path failed;
 *   3. Telegram REQUIRES Telegram.WebApp.openLink() for external URLs — a
 *      plain anchor click is silently dropped there.
 *
 * The doors below always fall through to a path that works, and always report
 * WHICH path worked so the page can give the user one exact instruction.
 */

const enc = new TextEncoder();

/** Telegram WebApp object when present (miniapp / telegram-app pages). */
function tg() {
  try { return globalThis.Telegram && Telegram.WebApp ? Telegram.WebApp : null; } catch { return null; }
}

/** Copy text in EVERY browser: async clipboard → hidden textarea + execCommand. */
export async function copyText(text) {
  const t = String(text ?? "");
  if (!t) throw new Error("nothing to copy");
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(t);
      return "clipboard";
    }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, t.length);
    const ok = document.execCommand && document.execCommand("copy");
    ta.remove();
    if (ok) return "execCommand";
    throw new Error("execCommand returned false");
  } catch {
    throw new Error("this browser blocked copy — select the text by hand and copy it manually");
  }
}

/**
 * Open an external URL through every door, in order of reliability:
 *   1. Telegram.WebApp.openLink (the ONLY reliable door inside Telegram)
 *   2. anchor click (normal browsers)
 *   3. window.open
 * Returns the door that worked, or null when all were blocked.
 */
export function openExternal(url) {
  const t = tg();
  if (t && typeof t.openLink === "function") {
    try { t.openLink(String(url)); return "telegram-openLink"; } catch { /* next door */ }
  }
  try {
    const a = document.createElement("a");
    a.href = String(url);
    a.target = "_blank";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    return "anchor";
  } catch { /* next door */ }
  try { return window.open(String(url), "_blank", "noopener") ? "window.open" : null; }
  catch { return null; }
}

/** The mail body for an encrypted envelope — same content as the kit's own backup body. */
export function backupMailBody(env) {
  const addr = String(env.address || "");
  return (
    "PesaRail encrypted wallet backup.\n\n" +
    "Address: " + addr + "\n" +
    "Created: " + (env.createdAt || new Date().toISOString()) + "\n" +
    "Restore: open https://rectangle.co.ke/wallet/ → Restore from backup, with your PIN.\n" +
    "The payload below is ENCRYPTED (AES-256-GCM) — it is useless without your PIN. Nobody can read it but you.\n\n" +
    JSON.stringify(env)
  );
}

/**
 * Gmail backup door, hardened for webviews.
 * @returns {Promise<{opened:boolean, via:string, copied:boolean, note:string}>}
 */
export async function gmailBackup(env, to) {
  const to0 = String(to || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to0)) throw new Error("enter your email address first — the backup goes there");
  const subject = "PesaRail wallet backup — " + String(env.address || "").slice(0, 8) + "…" + String(env.address || "").slice(-4);
  const body = backupMailBody(env);
  const compose =
    "https://mail.google.com/mail/?view=cm&fs=1&to=" + encodeURIComponent(to0) +
    "&su=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
  const via = openExternal(compose);
  let copied = false;
  if (!via) {
    // every popup door was blocked — arm the clipboard so the user can paste
    try { await copyText(JSON.stringify(env)); copied = true; } catch { copied = false; }
  }
  const viaNote = via
    ? "Gmail compose opened (" + via + ") — press send. The payload is useless without your PIN."
    : copied
      ? "Gmail could not be opened from this browser (popup blocked), so the encrypted payload is on your clipboard — open Gmail yourself, paste it, and send it to " + to0 + "."
      : "Gmail could not be opened and copy was blocked — tap 'Copy encrypted payload', then paste it into a new email to " + to0 + ".";
  return { opened: !!via, via, copied, note: viaNote };
}

/** Download an envelope as the standard backup file. */
export function backupDownload(env) {
  const name = "pesarail-wallet-backup.json";
  const blob = new Blob([JSON.stringify(env, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return name;
}
