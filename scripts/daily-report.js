// Evening report for the shop: collects the day's numbers from the orders database, keeps a snapshot of them
// (table daily_stats, so the history stays even after customer data is erased) and sends the summary to the
// shop's Telegram chat. Run by a systemd timer at 20:00 Luxembourg time; see deploy/printpoint-report.*.
//   node scripts/daily-report.js           collect, save and send
//   node scripts/daily-report.js --print   only print the report (nothing saved or sent)
// It reads only the database and the public printer status; it never touches customer details.
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

export const TIME_ZONE = "Europe/Luxembourg";

function localParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }).formatToParts(date).map((part) => [part.type, part.value])
  );
  return Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, Number(value)]));
}

// The moment (in ms) the current Luxembourg day began, summer or winter time alike.
export function dayStartMillis(now = new Date()) {
  const p = localParts(now);
  const midnightAsUtc = Date.UTC(p.year, p.month - 1, p.day);
  let guess = midnightAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const q = localParts(new Date(guess));
    guess += midnightAsUtc - Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute, q.second);
  }
  return guess;
}

export function luxDay(now = new Date()) {
  const p = localParts(now);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

const sqlTime = (millis) => new Date(millis).toISOString().slice(0, 19).replace("T", " ");
const euros = (cents) => `€${((cents || 0) / 100).toFixed(2)}`;

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

// The steps a visitor goes through before an order is printed, as the page reports them (anonymous events).
const FUNNEL = [
  ["visit", "Opened the page"],
  ["file_chosen", "Attached a file"],
  ["pages_read", "Saw the price"],
  ["submit_clicked", "Pressed the order button"],
  ["order_created", "Order created"],
  ["pay_shown", "Payment panel shown"],
  ["pay_window_opened", "Opened the payment window"],
  ["pay_confirming", "Said \"I paid\""],
  ["paid", "Payment confirmed"]
];
// Where a visitor stopped, by the last step reached (an order that needed no payment is finished, not stopped).
const STOPPED_AT = {
  visit: "Left without attaching a file",
  file_chosen: "Attached a file, left before pressing the order button",
  pages_read: "Attached a file, left before pressing the order button",
  submit_clicked: "Pressed the order button, but no order was created",
  order_created: "Order created, but never reached the payment panel",
  pay_shown: "Saw the payment panel, did not open it",
  pay_window_opened: "Opened the payment window, did not say \"I paid\"",
  pay_confirming: "Said \"I paid\", payment not confirmed yet"
};

// Follows each visitor (one random id per page load) through the steps. The owner's own devices are left out.
// Returns null when this server does not record funnel events.
export function collectFunnel(db, sinceSql) {
  if (!tableExists(db, "funnel_events")) return null;
  const rows = db.prepare("SELECT visit_id, step, detail, owner FROM funnel_events WHERE created_at >= ? ORDER BY id").all(sinceSql);
  const ownerVisits = new Set(rows.filter((row) => row.owner).map((row) => row.visit_id));
  const visits = new Map();
  for (const row of rows) {
    if (ownerVisits.has(row.visit_id)) continue;
    if (!visits.has(row.visit_id)) visits.set(row.visit_id, []);
    visits.get(row.visit_id).push(row);
  }

  const rank = new Map(FUNNEL.map(([step], index) => [step, index]));
  const priceOf = db.prepare("SELECT price_cents FROM orders WHERE order_code = ?");
  const reached = FUNNEL.map(() => 0);
  const stopped = new Map();
  const reasons = new Map();
  let finished = 0;
  let freeOrders = 0;

  for (const events of visits.values()) {
    let best = -1;
    let free = false;
    for (const event of events) {
      if (rank.has(event.step)) best = Math.max(best, rank.get(event.step));
      if (event.step === "order_created" && event.detail && priceOf.get(event.detail)?.price_cents === 0) free = true;
      if (event.step === "submit_blocked" || event.step === "order_error") {
        const key = `${event.step === "order_error" ? "Order failed" : "Order button blocked"}: ${event.detail || "unknown"}`;
        reasons.set(key, (reasons.get(key) || 0) + 1);
      }
    }
    if (best < 0) continue;
    for (let i = 0; i <= best; i += 1) reached[i] += 1;
    if (best === rank.get("paid") || free) {
      finished += 1;
      if (free) freeOrders += 1;
    } else {
      const label = STOPPED_AT[FUNNEL[best][0]];
      stopped.set(label, (stopped.get(label) || 0) + 1);
    }
  }
  return {
    visitors: reached[0],
    steps: FUNNEL.map(([, label], index) => ({ label, count: reached[index] })),
    finished, freeOrders,
    stopped: [...stopped].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
    reasons: [...reasons].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count)
  };
}

// Collects the numbers for the Luxembourg day that contains `now`.
export function collectStats(db, now = new Date()) {
  const start = sqlTime(dayStartMillis(now));
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const PAID = "pay_state IN ('paid', 'paid_by_promo')";

  const orders = one("SELECT COUNT(*) AS n FROM orders WHERE created_at >= ?", start).n;
  const paidToday = one(`
    SELECT COUNT(*) AS n, COALESCE(SUM(price_cents), 0) AS cents, COALESCE(SUM(copies * COALESCE(pages, 1)), 0) AS sheets,
           COALESCE(SUM(price_cents = 0), 0) AS free,
           COALESCE(SUM(print_status = 'printed'), 0) AS printed
    FROM orders WHERE ${PAID} AND COALESCE(paid_at, created_at) >= ?`, start);
  const closed = one("SELECT COUNT(*) AS n FROM orders WHERE pay_state IN ('cancelled', 'expired') AND COALESCE(pay_state_at, created_at) >= ?", start).n;
  const total = one(`
    SELECT COUNT(*) AS orders, COALESCE(SUM(${PAID}), 0) AS paid,
           COALESCE(SUM(CASE WHEN ${PAID} THEN price_cents END), 0) AS cents, MIN(created_at) AS since
    FROM orders`);

  const count = (where) => one(`SELECT COUNT(*) AS n FROM orders WHERE ${where}`).n;
  const attention = {
    awaitingPayment: count("pay_state = 'awaiting_payment'"),
    paymentReported: count("pay_state = 'payment_reported'"),
    paymentProblem: count("pay_state IN ('payment_problem', 'payment_mismatch')"),
    printFailed: count("print_status = 'failed'"),
    printWaiting: count("print_status IN ('queued', 'printing')")
  };

  const hasViews = tableExists(db, "page_views");
  const visitTimes = hasViews ? db.prepare("SELECT created_at FROM page_views WHERE created_at >= ?").all(start) : [];
  const visits = hasViews ? visitTimes.length : null;

  // Through the day: visits and new orders for each Luxembourg hour that had any.
  const hourOf = (sqlStamp) => localParts(new Date(`${sqlStamp.replace(" ", "T")}Z`)).hour;
  const byHour = new Map();
  const bump = (stamp, key) => {
    const hour = hourOf(stamp);
    const row = byHour.get(hour) || { hour, visits: 0, orders: 0 };
    row[key] += 1;
    byHour.set(hour, row);
  };
  visitTimes.forEach((row) => bump(row.created_at, "visits"));
  db.prepare("SELECT created_at FROM orders WHERE created_at >= ?").all(start).forEach((row) => bump(row.created_at, "orders"));
  const hours = [...byHour.values()].sort((a, b) => a.hour - b.hour);
  const paper = tableExists(db, "paper_tray") ? db.prepare("SELECT loaded, remaining FROM paper_tray WHERE id = 1").get() || null : null;

  // The print agent's last report: toner is the supply whose name or type says so (the Brother calls it "BK").
  let toner = null;
  if (tableExists(db, "printer_last_status")) {
    const last = db.prepare("SELECT received_at, markers FROM printer_last_status WHERE id = 1").get();
    const markers = last ? JSON.parse(last.markers || "[]") : [];
    const marker = markers.find((m) => m.level !== null && m.level !== undefined);
    if (marker) {
      toner = { level: marker.level, low: marker.low ?? null, ageMinutes: Math.max(0, Math.round((now.getTime() - last.received_at) / 60000)) };
    }
  }

  const funnel = collectFunnel(db, start);
  const funnelAll = collectFunnel(db, "0000-00-00");
  const funnelSince = tableExists(db, "funnel_events") ? db.prepare("SELECT MIN(created_at) AS d FROM funnel_events").get().d : null;

  return {
    funnel, funnelAll, funnelSince,
    day: luxDay(now), visits, hours, orders,
    paidOrders: paidToday.n, paidCents: paidToday.cents, sheets: paidToday.sheets, freeOrders: paidToday.free,
    printed: paidToday.printed, closed, attention, paper, toner,
    totalOrders: total.orders, totalPaid: total.paid, totalCents: total.cents, since: total.since
  };
}

export function formatReport(stats, { printer = null, now = new Date() } = {}) {
  const when = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(now);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const a = stats.attention;
  const lines = [`📊 Print CV — report for ${when}, ${clock} Luxembourg`, "", "Today"];
  if (stats.visits !== null) lines.push(`• Visits: ${stats.visits}`);
  lines.push(`• Orders: ${stats.orders}`);
  lines.push(`• Paid: ${stats.paidOrders}${stats.freeOrders ? ` (of which free: ${stats.freeOrders})` : ""} · income ${euros(stats.paidCents)} · ${stats.sheets} ${stats.sheets === 1 ? "sheet" : "sheets"} · printed ${stats.printed}`);
  lines.push(`• Cancelled or expired: ${stats.closed}`);

  if (stats.hours.length) {
    const label = (hour) => `${String(hour).padStart(2, "0")}:00`;
    lines.push("", "During the day (Luxembourg time)");
    for (const { hour, visits, orders } of stats.hours) {
      const parts = [];
      if (visits) parts.push(`${visits} ${visits === 1 ? "visit" : "visits"}`);
      if (orders) parts.push(`${orders} ${orders === 1 ? "order" : "orders"}`);
      lines.push(`• ${label(hour)}–${label((hour + 1) % 24)}: ${parts.join(", ")}`);
    }
  }

  if (stats.funnel) {
    const f = stats.funnel;
    lines.push("", `Visitors' path today (${f.visitors} ${f.visitors === 1 ? "visitor" : "visitors"}, owner devices left out)`);
    if (f.visitors === 0) {
      lines.push("• Nobody opened the page");
    } else {
      f.steps.forEach((step, index) => {
        if (step.count === 0 && index > 0) return;
        lines.push(`• ${step.label}: ${step.count}${index > 0 ? ` (${Math.round((step.count / f.visitors) * 100)}%)` : ""}`);
      });
      if (f.freeOrders) lines.push(`• (${f.freeOrders} free ${f.freeOrders === 1 ? "order needed" : "orders needed"} no payment)`);
      if (f.stopped.length) {
        lines.push("", "Where they stopped");
        for (const item of f.stopped) lines.push(`• ${item.label}: ${item.count}`);
      } else {
        lines.push("", "Where they stopped: nobody, every visitor finished");
      }
      for (const item of f.reasons) lines.push(`• ${item.label} (${item.count})`);
    }
    const all = stats.funnelAll;
    if (all && all.visitors) {
      const at = (i) => all.steps[i].count;
      lines.push(`Since ${stats.funnelSince.slice(0, 10)}: ${all.visitors} visitors → ${at(1)} attached a file → ${at(4)} ordered → ${all.finished} finished`);
    }
  }

  const todo = [];
  if (a.paymentProblem) todo.push(`⚠️ ${a.paymentProblem} with a payment problem`);
  if (a.paymentReported) todo.push(`💶 ${a.paymentReported} reported as paid, not confirmed yet`);
  if (a.printFailed) todo.push(`🖨 ${a.printFailed} failed to print`);
  if (a.printWaiting) todo.push(`🖨 ${a.printWaiting} waiting in the print queue`);
  if (a.awaitingPayment) todo.push(`⏳ ${a.awaitingPayment} waiting for payment`);
  lines.push("", todo.length ? "Needs attention" : "Needs attention: nothing", ...todo.map((line) => `• ${line}`));

  const state = { online: "online 🟢", attention: "needs attention 🔴", offline: "offline 🔴" }[printer] || "unknown";
  lines.push("", `Printer: ${state}`);
  if (stats.toner) {
    const { level, low, ageMinutes } = stats.toner;
    const lowNote = low !== null && level <= low ? " ⚠️ low, order a new cartridge" : "";
    const old = ageMinutes >= 10 ? ` (last report ${ageMinutes >= 120 ? `${Math.round(ageMinutes / 60)} h` : `${ageMinutes} min`} ago)` : "";
    lines.push(`Toner: ${level}%${lowNote}${old}`);
  } else {
    lines.push("Toner: unknown (the print agent has not reported it)");
  }
  if (stats.paper) lines.push(`Paper: about ${stats.paper.remaining} of ${stats.paper.loaded} sheets left`);
  lines.push(`All time${stats.since ? ` (since ${stats.since.slice(0, 10)})` : ""}: ${stats.totalOrders} orders, ${stats.totalPaid} paid, ${euros(stats.totalCents)}`);
  return lines.join("\n");
}

// One row per Luxembourg day; running it again the same day replaces that day's row.
export function saveSnapshot(db, stats) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_stats (
      day TEXT PRIMARY KEY, visits INTEGER, orders INTEGER, paid_orders INTEGER, free_orders INTEGER,
      paid_cents INTEGER, sheets INTEGER, printed INTEGER, closed INTEGER,
      saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  db.prepare(`
    INSERT INTO daily_stats (day, visits, orders, paid_orders, free_orders, paid_cents, sheets, printed, closed)
    VALUES (@day, @visits, @orders, @paidOrders, @freeOrders, @paidCents, @sheets, @printed, @closed)
    ON CONFLICT(day) DO UPDATE SET visits = excluded.visits, orders = excluded.orders, paid_orders = excluded.paid_orders,
      free_orders = excluded.free_orders, paid_cents = excluded.paid_cents, sheets = excluded.sheets,
      printed = excluded.printed, closed = excluded.closed, saved_at = CURRENT_TIMESTAMP
  `).run({ ...stats, visits: stats.visits ?? 0 });
}

async function printerState(env) {
  try {
    const response = await fetch(`http://127.0.0.1:${env.PORT || 3030}/api/printer-status`, { signal: AbortSignal.timeout(5000) });
    return (await response.json()).status || null;
  } catch {
    return null;
  }
}

async function sendToTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw new Error("Telegram is not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).");
  const base = env.TELEGRAM_API_BASE || "https://api.telegram.org";
  const response = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Telegram answered ${response.status}`);
}

// Returns the report text. With { dryRun: true } nothing is saved or sent.
export async function run({ env = process.env, db, now = new Date(), dryRun = false } = {}) {
  const stats = collectStats(db, now);
  const text = formatReport(stats, { printer: await printerState(env), now });
  if (dryRun) return text;
  saveSnapshot(db, stats);
  await sendToTelegram(env, text);
  return text;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const db = new Database(path.join(process.env.DATA_DIR || path.join(root, "data"), "orders.db"), { fileMustExist: true });
  const dryRun = process.argv.includes("--print");
  run({ db, dryRun })
    .then((text) => { if (dryRun) console.log(text); else console.log(`Report sent (${text.length} characters).`); })
    .catch((error) => { console.error(`Daily report failed: ${error.message}`); process.exit(1); });
}
