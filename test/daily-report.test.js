import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { isolateEnvironment, startFakeTelegram, startServer } from "./helpers.js";

const fake = await startFakeTelegram();
isolateEnvironment({ TELEGRAM_API_BASE: fake.url, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "42", PRINT_AGENT_TOKEN: "agent-secret" });
const report = await import("../scripts/daily-report.js");

let ctx;
before(async () => {
  ctx = await startServer();
});
after(() => {
  ctx.server.close();
  fake.server.close();
});

// 11 Dec 2026, 19:05 UTC = 20:05 in Luxembourg (winter time): the day began at 23:00 UTC the day before.
const NOW = new Date("2026-12-11T19:05:00Z");
let n = 0;
function add(fields) {
  n += 1;
  ctx.db.prepare(`
    INSERT INTO orders (order_code, customer_email, copies, pages, print_mode, original_name, stored_name, created_at, price_cents, pay_state, pay_state_at, paid_at, print_status)
    VALUES (@code, @email, @copies, @pages, 'black-white', 'cv.pdf', @stored, @created, @price, @state, @stateAt, @paidAt, @print)
  `).run({
    code: `QP-${String(n).padStart(6, "0")}`, email: "secret.person@example.test", copies: 4, pages: 1, stored: `f${n}`,
    created: "2026-12-11 10:00:00", price: 100, state: "paid", stateAt: null, paidAt: "2026-12-11 10:05:00", print: "printed", ...fields
  });
}

test("a Luxembourg day starts at local midnight, in winter and in summer", () => {
  assert.equal(new Date(report.dayStartMillis(NOW)).toISOString(), "2026-12-10T23:00:00.000Z");
  assert.equal(new Date(report.dayStartMillis(new Date("2026-07-01T18:00:00Z"))).toISOString(), "2026-06-30T22:00:00.000Z");
  // Just after midnight local time still belongs to the new day.
  assert.equal(report.luxDay(new Date("2026-12-10T23:30:00Z")), "2026-12-11");
  assert.equal(report.luxDay(new Date("2026-12-10T22:30:00Z")), "2026-12-10");
  // The day the clocks go forward is only 23 hours long.
  assert.equal(new Date(report.dayStartMillis(new Date("2026-03-29T12:00:00Z"))).toISOString(), "2026-03-28T23:00:00.000Z");
});

test("the day's numbers are counted for the Luxembourg day only", () => {
  ctx.db.prepare("INSERT INTO page_views (created_at) VALUES ('2026-12-11 08:00:00'), ('2026-12-11 09:00:00'), ('2026-12-10 12:00:00'), ('2026-12-03 12:00:00')").run();
  add({}); // paid and printed today, €1.00, 4 sheets
  add({ price: 0, pay_state: undefined, state: "paid_by_promo", paidAt: "2026-12-11 11:00:00", print: null }); // free promo order
  add({ created: "2026-12-10 22:30:00", paidAt: "2026-12-10 22:35:00" }); // 23:30 yesterday in Luxembourg: not today
  add({ state: "awaiting_payment", paidAt: null, print: null });
  add({ state: "payment_reported", paidAt: null, print: null });
  add({ state: "cancelled", stateAt: "2026-12-11 12:00:00", paidAt: null, print: null });
  add({ print: "failed" }); // paid today, print failed

  const stats = report.collectStats(ctx.db, NOW);
  assert.equal(stats.day, "2026-12-11");
  assert.equal(stats.visits, 2);
  // 08:00 and 09:00 UTC are 09:00 and 10:00 in Luxembourg; orders were placed at 10:00 UTC = 11:00 there.
  assert.deepEqual(stats.hours.map((h) => [h.hour, h.visits]).slice(0, 2), [[9, 1], [10, 1]]);
  assert.equal(stats.hours.find((h) => h.hour === 11).orders, 6);
  assert.equal(stats.orders, 6);
  assert.equal(stats.paidOrders, 3);
  assert.equal(stats.freeOrders, 1);
  assert.equal(stats.paidCents, 200);
  assert.equal(stats.sheets, 12);
  assert.equal(stats.printed, 1);
  assert.equal(stats.closed, 1);
  assert.deepEqual(stats.attention, { awaitingPayment: 1, paymentReported: 1, paymentProblem: 0, printFailed: 1, printWaiting: 0 });
  assert.equal(stats.totalOrders, 7);
});

test("the message is readable, lists what needs attention, and holds no customer details", () => {
  const stats = report.collectStats(ctx.db, NOW);
  const text = report.formatReport({ ...stats, paper: { loaded: 250, remaining: 227 } }, { printer: "offline", now: NOW });
  assert.match(text, /report for Fri, 11 Dec 2026, 20:05 Luxembourg/);
  assert.match(text, /Visits: 2\n/);
  assert.doesNotMatch(text, /7 days/);
  assert.match(text, /During the day \(Luxembourg time\)\n• 09:00–10:00: 1 visit\n• 10:00–11:00: 1 visit\n• 11:00–12:00: 6 orders/);
  assert.match(text, /Paid: 3 \(of which free: 1\) · income €2\.00 · 12 sheets · printed 1/);
  assert.match(text, /1 failed to print/);
  assert.match(text, /1 reported as paid, not confirmed yet/);
  assert.match(text, /1 waiting for payment/);
  assert.match(text, /Printer: offline/);
  assert.match(text, /about 227 of 250 sheets/);
  assert.doesNotMatch(text, /secret\.person|example\.test|QP-0/);
  assert.ok(text.length < 1500);

  const quiet = report.formatReport({ ...stats, attention: { awaitingPayment: 0, paymentReported: 0, paymentProblem: 0, printFailed: 0, printWaiting: 0 }, paper: null }, { printer: null, now: NOW });
  assert.match(quiet, /Needs attention: nothing/);
  assert.match(quiet, /Printer: unknown/);
});

test("running it sends one message to the shop's chat and keeps a snapshot; a second run the same day replaces it", async () => {
  const env = { ...process.env, PORT: "1" }; // nothing listens there: the printer state is just "unknown"
  const before = fake.callsTo("sendMessage").length;
  const text = await report.run({ env, db: ctx.db, now: NOW });
  const sent = fake.callsTo("sendMessage");
  assert.equal(sent.length, before + 1);
  const body = JSON.parse(sent.at(-1).body);
  assert.equal(body.chat_id, "42");
  assert.equal(body.text, text);
  assert.match(text, /Printer: unknown/);

  await report.run({ env, db: ctx.db, now: NOW });
  const rows = ctx.db.prepare("SELECT * FROM daily_stats").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, "2026-12-11");
  assert.equal(rows[0].orders, 6);
  assert.equal(rows[0].paid_cents, 200);
});

test("--print mode neither sends nor saves, and a missing Telegram setup is reported clearly", async () => {
  const before = fake.callsTo("sendMessage").length;
  ctx.db.prepare("DELETE FROM daily_stats").run();
  const text = await report.run({ env: { ...process.env, PORT: "1" }, db: ctx.db, now: NOW, dryRun: true });
  assert.match(text, /Print CV/);
  assert.equal(fake.callsTo("sendMessage").length, before);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM daily_stats").get().n, 0);
  await assert.rejects(report.run({ env: { PORT: "1" }, db: ctx.db, now: NOW }), /Telegram is not configured/);
});

test("toner: the server keeps the agent's last report, and the evening report shows the level", async () => {
  const noReport = report.formatReport(report.collectStats(ctx.db, NOW), { printer: "online", now: NOW });
  assert.match(noReport, /Toner: unknown/);

  const post = (body) => fetch(`${ctx.base}/api/agent/status`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer agent-secret" }, body: JSON.stringify(body)
  });
  assert.equal((await post({ printer: "Brother", state: "idle", markers: [{ name: "BK", level: 100, low: 16 }] })).status, 204);
  const row = ctx.db.prepare("SELECT state, markers FROM printer_last_status WHERE id = 1").get();
  assert.equal(row.state, "idle");
  assert.deepEqual(JSON.parse(row.markers), [{ name: "BK", level: 100, low: 16 }]);

  const fresh = new Date(ctx.db.prepare("SELECT received_at FROM printer_last_status WHERE id = 1").get().received_at + 60_000);
  const text = report.formatReport(report.collectStats(ctx.db, fresh), { printer: "online", now: fresh });
  assert.match(text, /Toner: 100%\n/);

  await post({ printer: "Brother", state: "idle", markers: [{ name: "BK", level: 12, low: 16 }] });
  const low = new Date(ctx.db.prepare("SELECT received_at FROM printer_last_status WHERE id = 1").get().received_at + 30 * 60_000);
  const lowText = report.formatReport(report.collectStats(ctx.db, low), { printer: "online", now: low });
  assert.match(lowText, /Toner: 12% ⚠️ low, order a new cartridge \(last report 30 min ago\)/);
});

test("the report says where visitors stopped before an order was printed", () => {
  // A server that does not record funnel events just leaves the section out.
  assert.equal(report.collectStats(ctx.db, NOW).funnel, null);
  assert.doesNotMatch(report.formatReport(report.collectStats(ctx.db, NOW), { now: NOW }), /Visitors' path/);

  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS funnel_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      visit_id TEXT NOT NULL, step TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', owner INTEGER NOT NULL DEFAULT 0
    )`);
  const log = (visit, steps, { owner = 0, at = "2026-12-11 09:00:00" } = {}) => {
    for (const step of steps) {
      const [name, detail = ""] = Array.isArray(step) ? step : [step];
      ctx.db.prepare("INSERT INTO funnel_events (created_at, visit_id, step, detail, owner) VALUES (?, ?, ?, ?, ?)").run(at, visit, name, detail, owner);
    }
  };
  add({ price: 0 });
  const freeCode = `QP-${String(n).padStart(6, "0")}`;
  add({});
  const paidCode = `QP-${String(n).padStart(6, "0")}`;
  const FILE = ["visit", "file_chosen", "pages_read"];
  log("v1", ["visit"]);
  log("v2", ["visit"]);
  log("v3", FILE);
  log("v4", [...FILE, "submit_clicked", ["submit_blocked", "form_invalid"]]);
  log("v5", [...FILE, "submit_clicked", ["order_created", freeCode]]); // a free order: nothing to pay, so finished
  log("v6", [...FILE, "submit_clicked", ["order_created", paidCode], "pay_shown", "pay_window_opened"]);
  log("v7", [...FILE, "submit_clicked", ["order_created", paidCode], "pay_shown", "pay_window_opened", "pay_confirming", "paid"]);
  log("owner", ["visit", "file_chosen"], { owner: 1 }); // the owner's own devices do not count
  log("old", ["visit"], { at: "2026-12-09 12:00:00" }); // yesterday-and-before: only in the all-time line

  const funnel = report.collectStats(ctx.db, NOW).funnel;
  assert.equal(funnel.visitors, 7);
  assert.deepEqual(funnel.steps.map((s) => s.count), [7, 5, 5, 4, 3, 2, 2, 1, 1]);
  assert.equal(funnel.finished, 2);
  assert.equal(funnel.freeOrders, 1);
  assert.deepEqual(funnel.stopped, [
    { label: "Left without attaching a file", count: 2 },
    { label: "Attached a file, left before pressing the order button", count: 1 },
    { label: "Pressed the order button, but no order was created", count: 1 },
    { label: "Opened the payment window, did not say \"I paid\"", count: 1 }
  ]);
  assert.deepEqual(funnel.reasons, [{ label: "Order button blocked: form_invalid", count: 1 }]);

  const text = report.formatReport(report.collectStats(ctx.db, NOW), { printer: "online", now: NOW });
  assert.match(text, /Visitors' path today \(7 visitors, owner devices left out\)/);
  assert.match(text, /• Opened the page: 7\n• Attached a file: 5 \(71%\)/);
  assert.match(text, /\(1 free order needed no payment\)/);
  assert.match(text, /Where they stopped\n• Left without attaching a file: 2/);
  assert.match(text, /• Order button blocked: form_invalid \(1\)/);
  assert.match(text, /Since 2026-12-09: 8 visitors → 5 attached a file → 3 ordered → 2 finished/);
  assert.doesNotMatch(text, /owner/i.test("") ? /x/ : /QP-0/);
});
