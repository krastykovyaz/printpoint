#!/usr/bin/env node
// Where do visitors stop? Reads the anonymous funnel events and the orders table.
// Usage: node scripts/funnel.js [days=7] [--with-owner]
import Database from "better-sqlite3";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const days = Number(process.argv.find((a) => /^\d+$/.test(a))) || 7;
const withOwner = process.argv.includes("--with-owner");
const db = new Database(process.env.DB_PATH || path.join(here, "..", "data", "orders.db"), { readonly: true });

const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='funnel_events'").get();
if (!hasTable) {
  console.log("No funnel data yet: the server creates the table when it starts with this version. Restart it, then run this again.");
  process.exit(0);
}

const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
const rows = db.prepare(
  `SELECT visit_id, step, detail, owner FROM funnel_events WHERE created_at >= ? ${withOwner ? "" : "AND owner = 0"} ORDER BY id`
).all(since);

// A visit that came from an owner device in any of its events is left out entirely.
const ownerVisits = new Set(rows.filter((r) => r.owner).map((r) => r.visit_id));
const visits = new Map();
for (const r of rows) {
  if (!withOwner && ownerVisits.has(r.visit_id)) continue;
  if (!visits.has(r.visit_id)) visits.set(r.visit_id, []);
  visits.get(r.visit_id).push(r);
}

const FUNNEL = [
  ["visit", "Opened the page"],
  ["file_chosen", "Attached a file"],
  ["pages_read", "Price shown (pages counted)"],
  ["submit_clicked", "Pressed the order button"],
  ["order_created", "Order created"],
  ["pay_shown", "Payment panel shown"],
  ["pay_window_opened", "Opened the payment window"],
  ["pay_confirming", "Said \"I paid\""],
  ["paid", "Payment confirmed"]
];
const rank = new Map(FUNNEL.map(([step], i) => [step, i]));

const reached = FUNNEL.map(() => 0);
const lastStep = new Map();
const blocked = new Map();
const errors = new Map();
const restarts = new Map();
const orderCodes = [];
for (const [, events] of visits) {
  let best = -1;
  for (const e of events) {
    if (rank.has(e.step)) best = Math.max(best, rank.get(e.step));
    if (e.step === "submit_blocked") blocked.set(e.detail, (blocked.get(e.detail) || 0) + 1);
    if (e.step === "order_error") errors.set(e.detail, (errors.get(e.detail) || 0) + 1);
    if (e.step === "restart_clicked") restarts.set(e.detail || "-", (restarts.get(e.detail || "-") || 0) + 1);
    if (e.step === "order_created" && e.detail) orderCodes.push(e.detail);
  }
  for (let i = 0; i <= best; i += 1) reached[i] += 1;
  const label = best >= 0 ? FUNNEL[best][1] : "(no step)";
  lastStep.set(label, (lastStep.get(label) || 0) + 1);
}

const total = reached[0] || 0;
console.log(`Funnel, last ${days} day(s), ${withOwner ? "including" : "excluding"} owner devices, ${visits.size} page loads\n`);
console.log("Step".padEnd(34), "Visits".padStart(7), "of previous".padStart(12), "of all".padStart(8));
FUNNEL.forEach(([, label], i) => {
  const prev = i === 0 ? reached[0] : reached[i - 1];
  const pctPrev = i === 0 ? "" : prev ? `${Math.round((100 * reached[i]) / prev)}%` : "-";
  const pctAll = total ? `${Math.round((100 * reached[i]) / total)}%` : "-";
  console.log(label.padEnd(34), String(reached[i]).padStart(7), pctPrev.padStart(12), pctAll.padStart(8));
});

console.log("\nWhere visitors stopped (last step reached):");
for (const [label, n] of [...lastStep].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${label}`);

const show = (title, map) => {
  if (!map.size) return;
  console.log(`\n${title}`);
  for (const [k, n] of [...map].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${k || "-"}`);
};
show("Order button pressed but blocked (reason):", blocked);
show("Server refused the order (code):", errors);
show("Left the payment panel with \"Restart\" (payment state):", restarts);

if (orderCodes.length) {
  const marks = orderCodes.map(() => "?").join(",");
  const outcome = db.prepare(`SELECT COALESCE(pay_state, 'none') AS s, COUNT(*) AS n FROM orders WHERE order_code IN (${marks}) GROUP BY s`).all(...orderCodes);
  console.log("\nOutcome of the orders these visitors created:");
  for (const o of outcome) console.log(`  ${String(o.n).padStart(4)}  ${o.s}`);
}
if (!visits.size) console.log("\nNo visits recorded yet in this period.");
