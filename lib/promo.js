// Promo codes: a 100% discount, a limited number of uses, an optional expiry, and a log of every redemption.
// Everything here works on the order database passed in, so tests can use a throwaway one.
import { sendPromoRedemptionRecord } from "./promo-hook.js";

export { sendPromoRedemptionRecord };

export class PromoError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason; // "invalid" | "expired" | "used_up"
  }
}

export const PROMO_MESSAGES = {
  invalid: "That promo code is not valid.",
  expired: "That promo code has expired.",
  used_up: "That promo code has already been used."
};

export function initPromo(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS promo_codes (
      code TEXT PRIMARY KEY,
      person TEXT,
      expires_at TEXT,
      max_uses INTEGER NOT NULL DEFAULT 1,
      used_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS promo_redemptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      redeemed_at TEXT NOT NULL,
      order_code TEXT NOT NULL UNIQUE,
      list_price_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL,
      person TEXT,
      deal_status TEXT
    );
  `);
}

// Codes are typed by people: ignore case, spaces and a stray dash at the ends. Returns "" when nothing usable is left.
export function normalizeCode(raw) {
  const code = String(raw ?? "").normalize("NFKC").toUpperCase().replace(/\s+/g, "");
  return /^[A-Z0-9][A-Z0-9_-]{1,38}[A-Z0-9]$/.test(code) ? code : "";
}

// An expiry of 2026-12-31 means the code still works all of that day (UTC); a full timestamp is taken as given.
export function expiryMillis(expiresAt) {
  if (!expiresAt) return null;
  const text = String(expiresAt).trim();
  const millis = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T23:59:59.999Z`) : Date.parse(text);
  return Number.isFinite(millis) ? millis : NaN;
}

function splitCsvLine(line) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') { cell += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === "," || char === ";" || char === "\t") { cells.push(cell.trim()); cell = ""; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

// Reads the owner's list: code, person, expiry, uses (a header line is optional; blank expiry = never, blank uses = 1).
export function parseCodesCsv(text) {
  const rows = [];
  const problems = [];
  const lines = String(text).replace(/^﻿/, "").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith("#")) return;
    const [rawCode, person = "", expiry = "", uses = ""] = splitCsvLine(line);
    if (index === 0 && /^code$/i.test(rawCode)) return;
    const code = normalizeCode(rawCode);
    const maxUses = uses === "" ? 1 : Number(uses);
    if (!code) problems.push(`line ${index + 1}: "${rawCode}" is not a usable code`);
    else if (!Number.isInteger(maxUses) || maxUses < 1) problems.push(`line ${index + 1}: uses must be a whole number of 1 or more`);
    else if (expiry && !Number.isFinite(expiryMillis(expiry))) problems.push(`line ${index + 1}: expiry "${expiry}" is not a date (use YYYY-MM-DD)`);
    else rows.push({ code, person: person || null, expiresAt: expiry || null, maxUses });
  });
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.code)) problems.push(`code ${row.code} appears twice`);
    seen.add(row.code);
  }
  return { rows, problems };
}

// Adds new codes and updates person, expiry and uses of known ones. The number of uses already spent is never reset.
export function importCodes(db, rows) {
  const upsert = db.prepare(`
    INSERT INTO promo_codes (code, person, expires_at, max_uses) VALUES (@code, @person, @expiresAt, @maxUses)
    ON CONFLICT(code) DO UPDATE SET person = excluded.person, expires_at = excluded.expires_at, max_uses = excluded.max_uses
  `);
  db.transaction(() => rows.forEach((row) => upsert.run(row)))();
  return rows.length;
}

// Looks a code up without using it. Throws PromoError("invalid" | "expired" | "used_up").
export function checkCode(db, raw, now = Date.now()) {
  const code = normalizeCode(raw);
  const row = code ? db.prepare("SELECT * FROM promo_codes WHERE code = ?").get(code) : null;
  if (!row) throw new PromoError("invalid", PROMO_MESSAGES.invalid);
  const expires = expiryMillis(row.expires_at);
  if (expires !== null && !(now <= expires)) throw new PromoError("expired", PROMO_MESSAGES.expired);
  if (row.used_count >= row.max_uses) throw new PromoError("used_up", PROMO_MESSAGES.used_up);
  return { code: row.code, person: row.person };
}

// Uses the code once and logs it. Call inside the same transaction that saves the order, so a code that is
// used up between the check and the save rolls the order back too.
export function redeemCode(db, raw, { orderCode, listPriceCents }, now = Date.now()) {
  const { code, person } = checkCode(db, raw, now);
  const spent = db.prepare("UPDATE promo_codes SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses").run(code);
  if (spent.changes !== 1) throw new PromoError("used_up", PROMO_MESSAGES.used_up);
  const record = {
    code,
    redeemedAt: new Date(now).toISOString().slice(0, 19).replace("T", " "),
    orderCode,
    listPriceCents,
    discountCents: listPriceCents,
    person
  };
  db.prepare(`
    INSERT INTO promo_redemptions (code, redeemed_at, order_code, list_price_cents, discount_cents, person)
    VALUES (@code, @redeemedAt, @orderCode, @listPriceCents, @discountCents, @person)
  `).run(record);
  return record;
}

// An order that could not be delivered to the shop is deleted; its code use is given back.
export function releaseRedemption(db, orderCode) {
  db.transaction(() => {
    const row = db.prepare("SELECT code FROM promo_redemptions WHERE order_code = ?").get(orderCode);
    if (!row) return;
    db.prepare("DELETE FROM promo_redemptions WHERE order_code = ?").run(orderCode);
    db.prepare("UPDATE promo_codes SET used_count = MAX(0, used_count - 1) WHERE code = ?").run(row.code);
  })();
}

export function listRedemptions(db, limit = 1000) {
  return db.prepare(`
    SELECT code, redeemed_at AS redeemedAt, order_code AS orderCode, list_price_cents AS listPriceCents,
           discount_cents AS discountCents, person, deal_status AS dealStatus
    FROM promo_redemptions ORDER BY id DESC LIMIT ?
  `).all(limit);
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  // A leading = + - @ would be run as a formula by a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function redemptionsCsv(rows) {
  const lines = [["code", "time_utc", "order", "list_price_eur", "discount_eur", "person", "grandlivre_deal"].join(",")];
  for (const row of rows) {
    lines.push([
      row.code, row.redeemedAt, row.orderCode, (row.listPriceCents / 100).toFixed(2),
      (row.discountCents / 100).toFixed(2), row.person, row.dealStatus
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export function redemptionsText(rows, limit = 20) {
  if (!rows.length) return "🎟 No promo codes have been used yet.";
  const shown = rows.slice(0, limit).map((row) =>
    `${row.redeemedAt} · ${row.code} · ${row.orderCode} · list €${(row.listPriceCents / 100).toFixed(2)} −100%${row.person ? ` · ${row.person}` : ""}`);
  return [`🎟 Promo redemptions (${rows.length} in total, newest first)`, ...shown].join("\n");
}

// ---- Grandlivre deal -------------------------------------------------------------------------------
// Grandlivre rejects an amount of 0, so a promo order is recorded there at the LIST price with the note
// "Promo <code> −100%". POST /api/v1/purchases only creates a deal that waits for the person's yes; it is
// not the final record of the redemption (the log above is). The key needs the deals scope and stays on the
// server: it is read from GRANDLIVRE_DEALS_KEY, never sent to the browser and never logged.

// Returns { baseUrl, key, live } or null. PROMO_DEAL_MODE=live also creates the deal after a clean dry run;
// anything else only does the dry run.
export function dealConfig(env = process.env) {
  const key = env.GRANDLIVRE_DEALS_KEY;
  if (!key) return null;
  let url;
  try {
    url = new URL(env.GRANDLIVRE_URL || "https://app.portemonnaie.space");
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) return null;
  return { baseUrl: url.origin, key, live: String(env.PROMO_DEAL_MODE || "").toLowerCase() === "live" };
}

async function postPurchase(config, body, fetchImpl) {
  const response = await fetchImpl(`${config.baseUrl}/api/v1/purchases`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, data };
}

// Never throws and never sends 0. Returns a short status that is stored with the redemption:
// skipped_no_key | skipped_no_person | dry_run_ok | created | duplicate | failed_<http status or "network">.
export async function recordPromoDeal(config, record, { fetchImpl = fetch } = {}) {
  if (!config) return "skipped_no_key";
  if (!record.person) return "skipped_no_person";
  if (!(record.listPriceCents > 0)) return "skipped_no_amount";
  const body = {
    person: record.person,
    amount: record.listPriceCents / 100,
    currency: "EUR",
    title: `Promo ${record.code} −100%`
  };
  try {
    const dry = await postPurchase(config, { ...body, dryRun: true }, fetchImpl);
    if (!dry.ok) return `failed_${dry.status}`;
    if (!config.live) return "dry_run_ok";
    const real = await postPurchase(config, body, fetchImpl);
    if (!real.ok) return `failed_${real.status}`;
    return real.data?.duplicate ? "duplicate" : "created";
  } catch {
    return "failed_network";
  }
}
