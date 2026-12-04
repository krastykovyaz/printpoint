import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { isolateEnvironment, orderForm, postOrder, startFakeTelegram, startServer, until } from "./helpers.js";

// A stand-in for Grandlivre: it must never see a pay link for a promo order, and never an amount of 0.
const gl = { calls: [] };
gl.server = await new Promise((resolve) => {
  const listener = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      gl.calls.push({ method: req.method, path: new URL(req.url, "http://x").pathname, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/v1/pay-links") return res.end(JSON.stringify({ link: { id: "lnk_1", token: "TOK1", url: "x" } }));
      if (req.url === "/api/v1/purchases") return res.end(JSON.stringify({ ok: true }));
      res.writeHead(404).end("{}");
    });
  }).listen(0, "127.0.0.1", () => resolve(listener));
});
gl.url = `http://127.0.0.1:${gl.server.address().port}`;

const tg = await startFakeTelegram();
const DEALS_KEY = "glk_deals_test_key";
isolateEnvironment({
  GRANDLIVRE_URL: gl.url, GRANDLIVRE_KEY: "glk_pay_test_key", GRANDLIVRE_WEBHOOK_SECRET: "whsec_test",
  GRANDLIVRE_DEALS_KEY: DEALS_KEY,
  TELEGRAM_API_BASE: tg.url, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "42"
});
const promo = await import("../lib/promo.js");
const { priceCents } = await import("../server.js");

let ctx;
before(async () => {
  ctx = await startServer();
  promo.importCodes(ctx.db, [
    { code: "FRIEND-ONE", person: "Anna Test", expiresAt: "2999-12-31", maxUses: 1 },
    { code: "TEAM3", person: null, expiresAt: null, maxUses: 3 },
    { code: "OLDCODE", person: "Old Friend", expiresAt: "2020-01-01", maxUses: 5 },
    { code: "SPENT", person: null, expiresAt: null, maxUses: 1 },
    { code: "CHECKONLY", person: null, expiresAt: null, maxUses: 1 }
  ]);
  ctx.db.prepare("UPDATE promo_codes SET used_count = 1 WHERE code = 'SPENT'").run();
});
after(() => {
  ctx.server.close();
  gl.server.close();
  tg.server.close();
});

const order = (code) => ctx.db.prepare("SELECT * FROM orders WHERE order_code = ?").get(code);
const redemptions = (code) => ctx.db.prepare("SELECT * FROM promo_redemptions WHERE code = ?").all(code);
const usedCount = (code) => ctx.db.prepare("SELECT used_count FROM promo_codes WHERE code = ?").get(code).used_count;
const orderCount = () => ctx.db.prepare("SELECT COUNT(*) AS n FROM orders").get().n;
const uploads = () => fs.readdirSync(process.env.UPLOAD_DIR);
const purchases = () => gl.calls.filter((call) => call.path === "/api/v1/purchases");

test("a valid code makes the order free, skips payment and marks it paid by promo", async () => {
  const list = priceCents(4, "black-white");
  assert.ok(list > 0);
  const { status, body } = await postOrder(ctx.base, orderForm({ promoCode: "friend-one" }));
  assert.equal(status, 201);
  assert.equal(body.mode, "promo");
  assert.equal(body.amount, "0.00");
  assert.equal(body.token, undefined, "no payment widget for a free order");

  const saved = order(body.orderCode);
  assert.equal(saved.price_cents, 0);
  assert.equal(saved.list_price_cents, list);
  assert.equal(saved.pay_state, "paid_by_promo");
  assert.equal(saved.promo_code, "FRIEND-ONE");
  assert.ok(saved.paid_at);
  assert.equal(saved.pay_link_id, null);
  assert.equal(gl.calls.filter((call) => call.path === "/api/v1/pay-links").length, 0, "no pay link was made");

  // The shop is told straight away, with the reason it is free.
  assert.ok(tg.callsTo("sendDocument").some((call) => call.body.includes("paid by promo FRIEND-ONE")));
  assert.ok(ctx.mailLog.some((mail) => mail.to?.[0]?.address === "shop@example.test" && !mail.subject.includes("NO PAYMENT YET")));
});

test("every redemption is logged: code, time, order, list price, discount, person", async () => {
  const [row] = redemptions("FRIEND-ONE");
  assert.ok(row);
  assert.match(row.redeemed_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(row.order_code, /^QP-[0-9A-F]{6}$/);
  assert.equal(row.list_price_cents, priceCents(4, "black-white"));
  assert.equal(row.discount_cents, row.list_price_cents);
  assert.equal(row.person, "Anna Test");
  assert.equal(order(row.order_code).promo_code, "FRIEND-ONE");
});

test("a one-time code cannot be used twice, and the second order is not saved", async () => {
  const before = orderCount();
  const filesBefore = uploads().length;
  const { status, body } = await postOrder(ctx.base, orderForm({ promoCode: "FRIEND-ONE" }));
  assert.equal(status, 400);
  assert.equal(body.code, "promo_used_up");
  assert.match(body.error, /already been used/);
  assert.equal(orderCount(), before);
  assert.equal(redemptions("FRIEND-ONE").length, 1);
  assert.equal(uploads().length, filesBefore, "the refused upload was deleted");
});

test("a code with several uses works that many times, then says it is used up", async () => {
  for (let i = 0; i < 3; i += 1) {
    const { status, body } = await postOrder(ctx.base, orderForm({ promoCode: " team3 " }));
    assert.equal(status, 201, `use ${i + 1}`);
    assert.equal(body.mode, "promo");
  }
  const fourth = await postOrder(ctx.base, orderForm({ promoCode: "TEAM3" }));
  assert.equal(fourth.status, 400);
  assert.equal(fourth.body.code, "promo_used_up");
  assert.equal(usedCount("TEAM3"), 3);
  assert.equal(redemptions("TEAM3").length, 3);
});

test("an unknown code shows a clear message and nothing is saved", async () => {
  const before = orderCount();
  const { status, body } = await postOrder(ctx.base, orderForm({ promoCode: "NOPE-NOPE" }));
  assert.equal(status, 400);
  assert.equal(body.code, "promo_invalid");
  assert.match(body.error, /not valid/);
  assert.equal(orderCount(), before);
});

test("an expired code is refused with its own message", async () => {
  const before = orderCount();
  const { status, body } = await postOrder(ctx.base, orderForm({ promoCode: "OLDCODE" }));
  assert.equal(status, 400);
  assert.equal(body.code, "promo_expired");
  assert.match(body.error, /expired/);
  assert.equal(orderCount(), before);
  assert.equal(usedCount("OLDCODE"), 0);
});

test("a code that was already used up before is refused", async () => {
  const { status, body } = await postOrder(ctx.base, orderForm({ promoCode: "SPENT" }));
  assert.equal(status, 400);
  assert.equal(body.code, "promo_used_up");
});

test("an order without a code is unchanged: it still goes to Grandlivre for payment", async () => {
  const { status, body } = await postOrder(ctx.base, orderForm());
  assert.equal(status, 201);
  assert.equal(body.mode, "grandlivre");
  assert.equal(order(body.orderCode).pay_state, "awaiting_payment");
  assert.equal(order(body.orderCode).list_price_cents, order(body.orderCode).price_cents);
});

test("checking a code does not use it, and guessing is rate limited", async () => {
  const check = (code) => fetch(`${ctx.base}/api/promo/check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  const first = await check("checkonly");
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true });
  assert.equal(usedCount("CHECKONLY"), 0);
  assert.equal((await check("OLDCODE")).status, 400);
  assert.equal((await (await check("wrong")).json()).code, "promo_invalid");
  let limited = false;
  for (let i = 0; i < 30 && !limited; i += 1) limited = (await check(`guess-${i}`)).status === 429;
  assert.ok(limited, "too many guesses are refused");
});

test("Grandlivre gets the LIST price with the promo note, as a dry run only, with the deals key", async () => {
  await until(() => purchases().length > 0);
  const [call] = purchases();
  assert.equal(call.auth, `Bearer ${DEALS_KEY}`);
  assert.equal(call.body.dryRun, true);
  assert.equal(call.body.amount, priceCents(4, "black-white") / 100);
  assert.equal(call.body.currency, "EUR");
  assert.equal(call.body.title, "Promo FRIEND-ONE −100%");
  assert.equal(call.body.person, "Anna Test");
  for (const sent of purchases()) {
    assert.ok(sent.body.amount > 0, "an amount of 0 is never sent");
    assert.equal(sent.body.dryRun, true, "nothing real is created unless PROMO_DEAL_MODE=live");
  }
  await until(() => redemptions("FRIEND-ONE")[0].deal_status === "dry_run_ok");
  // Codes without a person are logged but have nobody to send a deal to.
  assert.ok(redemptions("TEAM3").every((row) => row.deal_status === "skipped_no_person"));
});

test("live mode does a dry run first, then creates the deal; failures never throw", async () => {
  const sent = [];
  const fetchOk = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const record = { code: "ABC", person: "Anna", listPriceCents: 250 };
  const config = { baseUrl: "https://example.test", key: "k", live: true };
  assert.equal(await promo.recordPromoDeal(config, record, { fetchImpl: fetchOk }), "created");
  assert.deepEqual(sent.map((body) => body.dryRun), [true, undefined]);
  assert.ok(sent.every((body) => body.amount === 2.5));

  assert.equal(await promo.recordPromoDeal({ ...config, live: false }, record, { fetchImpl: fetchOk }), "dry_run_ok");
  const rejected = async () => ({ ok: false, status: 422, json: async () => ({}) });
  assert.equal(await promo.recordPromoDeal(config, record, { fetchImpl: rejected }), "failed_422");
  const broken = async () => { throw new Error("offline"); };
  assert.equal(await promo.recordPromoDeal(config, record, { fetchImpl: broken }), "failed_network");
  assert.equal(await promo.recordPromoDeal(null, record), "skipped_no_key");
  assert.equal(await promo.recordPromoDeal(config, { ...record, listPriceCents: 0 }, { fetchImpl: fetchOk }), "skipped_no_amount");
});

test("the deals key is only read from the environment and needs https (or localhost)", () => {
  assert.equal(promo.dealConfig({}), null);
  assert.equal(promo.dealConfig({ GRANDLIVRE_DEALS_KEY: "k", GRANDLIVRE_URL: "http://example.test" }), null);
  assert.equal(promo.dealConfig({ GRANDLIVRE_DEALS_KEY: "k" }).baseUrl, "https://app.portemonnaie.space");
  assert.equal(promo.dealConfig({ GRANDLIVRE_DEALS_KEY: "k", PROMO_DEAL_MODE: "live" }).live, true);
  assert.equal(promo.dealConfig({ GRANDLIVRE_DEALS_KEY: "k" }).live, false);
});

test("an order that could not be delivered gives its code use back", () => {
  promo.importCodes(ctx.db, [{ code: "GIVEBACK", person: null, expiresAt: null, maxUses: 1 }]);
  ctx.db.transaction(() => promo.redeemCode(ctx.db, "GIVEBACK", { orderCode: "QP-000000", listPriceCents: 100 }))();
  assert.equal(usedCount("GIVEBACK"), 1);
  promo.releaseRedemption(ctx.db, "QP-000000");
  assert.equal(usedCount("GIVEBACK"), 0);
  assert.equal(redemptions("GIVEBACK").length, 0);
});

test("the owner's list is read with its problems reported", () => {
  const { rows, problems } = promo.parseCodesCsv([
    "code,person,expiry,uses",
    "friend-1, Anna Test ,2026-12-31,2",
    "OPEN,,,",
    '"QUOTED-1","Smith, Jo",,1',
    "bad code!,x,,1",
    "LATE,x,31/12/2026,1",
    "ZERO,x,,0",
    "OPEN,,,"
  ].join("\n"));
  assert.deepEqual(rows.map((row) => [row.code, row.person, row.expiresAt, row.maxUses]), [
    ["FRIEND-1", "Anna Test", "2026-12-31", 2], ["OPEN", null, null, 1], ["QUOTED-1", "Smith, Jo", null, 1], ["OPEN", null, null, 1]
  ]);
  // Bad code, bad date, zero uses and a repeated code are all reported; the import script refuses a list with problems.
  assert.equal(problems.length, 4);
  assert.ok(problems.some((problem) => problem.includes("OPEN appears twice")));
});

test("a code works through the whole of its expiry day, not after", () => {
  promo.importCodes(ctx.db, [{ code: "DAYTEST", person: null, expiresAt: "2026-06-15", maxUses: 1 }]);
  assert.equal(promo.checkCode(ctx.db, "daytest", Date.parse("2026-06-15T23:00:00Z")).code, "DAYTEST");
  assert.throws(() => promo.checkCode(ctx.db, "daytest", Date.parse("2026-06-16T00:00:01Z")), { reason: "expired" });
});

test("re-importing a list keeps the uses already spent", () => {
  promo.importCodes(ctx.db, [{ code: "TEAM3", person: "Team", expiresAt: null, maxUses: 5 }]);
  assert.equal(usedCount("TEAM3"), 3);
  assert.equal(ctx.db.prepare("SELECT max_uses FROM promo_codes WHERE code = 'TEAM3'").get().max_uses, 5);
});

test("the redemption list and CSV show every redemption and are safe to open in a spreadsheet", () => {
  const rows = promo.listRedemptions(ctx.db);
  assert.ok(rows.length >= 4);
  const csv = promo.redemptionsCsv(rows);
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], "code,time_utc,order,list_price_eur,discount_eur,person,grandlivre_deal");
  assert.equal(lines.length, rows.length + 1);
  assert.ok(lines.some((line) => line.startsWith("FRIEND-ONE,") && line.includes(",Anna Test,")));
  assert.match(promo.redemptionsText(rows), /Promo redemptions \(\d+ in total/);

  const tricky = promo.redemptionsCsv([{ code: "X", redeemedAt: "t", orderCode: "QP-1", listPriceCents: 100, discountCents: 100, person: '=HYPERLINK("x"), "q"', dealStatus: null }]);
  assert.ok(tricky.includes(`"'=HYPERLINK(""x""), ""q"""`));
  assert.match(promo.redemptionsText([]), /No promo codes/);
});

test("the report script prints the same list and CSV from the database", () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "promo-report.js");
  const env = { ...process.env, DATA_DIR: process.env.DATA_DIR };
  const csv = execFileSync("node", [script, "--csv"], { env }).toString();
  assert.ok(csv.startsWith("code,time_utc,order,"));
  assert.ok(csv.includes("FRIEND-ONE"));
  const text = execFileSync("node", [script], { env }).toString();
  assert.match(text, /Codes \(used \/ allowed\)/);
  assert.match(text, /TEAM3 · 3\/5/);
});

test("the Grandlivre record hook exists and does nothing until it is filled in", async () => {
  assert.deepEqual(await promo.sendPromoRedemptionRecord({ code: "X" }), { sent: false, reason: "not configured yet" });
});
