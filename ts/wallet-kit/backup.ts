/**
 * backup.ts — the three backup doors for a self-custodial key:
 *   1. encrypted file download (always available, offline)
 *   2. Google Drive (Google Identity Services token → Drive REST upload)
 *   3. Gmail (compose the encrypted envelope to yourself via mailto)
 * Everything that leaves the device is the ENCRYPTED envelope — the PIN is
 * the only thing that can open it. The raw seed never enters a backup flow.
 */

import type { VaultEnvelope } from "./vault";

export const BACKUP_FILENAME = "pesarail-wallet-backup.json";

export function backupPayload(env: VaultEnvelope): string {
  return JSON.stringify(
    {
      format: "pesarail-encrypted-vault",
      note:
        "Encrypted PesaRail wallet backup. It is useless without your PIN. Open it at https://rectangle.co.ke/wallet/ (Restore from backup).",
      address: env.address,
      createdAt: env.createdAt,
      envelope: env,
    },
    null,
    2
  );
}

/** Door 1 — download the encrypted backup file. */
export function backupDownload(env: VaultEnvelope): void {
  const blob = new Blob([backupPayload(env)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = BACKUP_FILENAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

export function backupParse(text: string): VaultEnvelope {
  const obj = JSON.parse(text) as { format?: string; envelope?: VaultEnvelope };
  const env = obj.envelope ?? (obj as unknown as VaultEnvelope);
  if (!env || env.v !== 1 || !env.ct) throw new Error("not a PesaRail encrypted backup");
  return env;
}

/**
 * Door 2 — Google Drive. Uses Google Identity Services (GIS) token flow:
 * the site owner seals GOOGLE_CLIENT_ID in data/geek.json (gdrive.clientId).
 * The upload targets appDataFolder ("hidden app data") so the file does not
 * clutter the user's Drive, or DRIVE_FILE when folder policy forbids it.
 */
export interface DriveConfig {
  clientId: string;
  folder?: "appDataFolder" | "drive";
}

let gisLoaded: Promise<void> | null = null;
function loadGis(): Promise<void> {
  if (gisLoaded) return gisLoaded;
  gisLoaded = new Promise((resolve, reject) => {
    if ((globalThis as unknown as { google?: unknown }).google) return resolve();
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Google sign-in failed to load — check your connection"));
    document.head.appendChild(s);
  });
  return gisLoaded;
}

export async function backupGoogleDrive(env: VaultEnvelope, cfg: DriveConfig): Promise<string> {
  await loadGis();
  const google = (globalThis as unknown as { google?: any }).google;
  if (!google?.accounts?.oauth2) throw new Error("Google sign-in unavailable");
  const scope = cfg.folder === "drive" ? "https://www.googleapis.com/auth/drive.file" : "https://www.googleapis.com/auth/drive.appdata";
  const token = await new Promise<string>((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: cfg.clientId,
      scope,
      callback: (resp: { access_token?: string; error?: string }) => {
        if (resp.access_token) resolve(resp.access_token);
        else reject(new Error(resp.error || "Google authorization was cancelled"));
      },
    }).requestAccessToken();
  });
  const boundary = "pesarail" + Date.now().toString(36);
  const metadata = {
    name: BACKUP_FILENAME,
    parents: [cfg.folder === "drive" ? "root" : "appDataFolder"],
    mimeType: "application/json",
    description: "Encrypted PesaRail wallet backup (open with your PIN at rectangle.co.ke/wallet)",
  };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify(metadata) +
    `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n` +
    backupPayload(env) +
    `\r\n--${boundary}--`;
  const res = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Drive upload failed (${res.status})`);
  const j = (await res.json()) as { id: string };
  // Revoke the token immediately — least privilege in time.
  try {
    google.accounts.oauth2.revoke(token, () => {});
  } catch {}
  return j.id;
}

/**
 * Door 3 — Gmail. Opens Gmail compose addressed to yourself with the
 * ENCRYPTED envelope in the body (a few hundred characters — safe for URLs).
 * Subject carries the address so the user can find it later.
 */
export function backupGmail(env: VaultEnvelope, userEmail: string): void {
  const body = backupPayload(env);
  const subject = `PesaRail encrypted wallet backup — ${env.address.slice(0, 8)}…${env.address.slice(-4)}`;
  const url =
    "https://mail.google.com/mail/?view=cm&fs=1" +
    "&to=" + encodeURIComponent(userEmail || "me") +
    "&su=" + encodeURIComponent(subject) +
    "&body=" + encodeURIComponent(body);
  window.open(url, "_blank", "noopener");
}

/** Copy the encrypted payload to the clipboard (fourth small door). */
export async function backupCopy(env: VaultEnvelope): Promise<void> {
  await navigator.clipboard.writeText(backupPayload(env));
}
