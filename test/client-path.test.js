import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { isolateEnvironment, orderForm, postOrder, postWebhook, startFakeTelegram, startServer, until } from "./helpers.js";

// The client path has four steps, and each sends at most one email, however often a button is tapped.
const fake = await startFakeTelegram();
isolateEnvironment({ TELEGRAM_API_BASE: fake.url, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "42" });

let ctx;
before(async () => {
  ctx = await startServer();
});
after(() => {
  ctx.server.close();
  fake.server.close();
});

const tap = (action, code, id) => postWebhook(ctx.base, { callback_query: { id, data: `${action}:${code}`, message: { chat: { id: 42 } } } });
const answers = () => fake.callsTo("answerCallbackQuery").map((call) => JSON.parse(call.body).text);
// The "we received your order" email of an old-style order is sent in the background; it is not a status step.
const customerMails = () => ctx.mailLog.filter((mail) => mail.to?.[0]?.address === "customer@example.test" && !/We received/.test(mail.subject));

test("tapping Delivery twice emails the customer once, and the text names the Student Lounge", async () => {
  const { body } = await postOrder(ctx.base, orderForm());
  ctx.mailLog.length = 0;
  await tap("delivery", body.orderCode, "d1");
  await until(() => answers().some((text) => text.includes("Client notified")));
  await tap("delivery", body.orderCode, "d2");
  await tap("delivery", body.orderCode, "d3");
  await until(() => answers().filter((text) => text.startsWith("Already sent")).length === 2);

  assert.equal(customerMails().length, 1);
  assert.match(customerMails()[0].subject, /out for delivery/);
  assert.match(customerMails()[0].text, /Student Lounge/);
});

test("Printing is only a note for the shop: no email to the customer, however often it is tapped", async () => {
  const { body } = await postOrder(ctx.base, orderForm());
  ctx.mailLog.length = 0;
  await tap("printing", body.orderCode, "p1");
  await tap("printing", body.orderCode, "p2");
  await until(() => answers().filter((text) => text.includes("no email")).length === 2);
  assert.equal(customerMails().length, 0);
});

test("Order ready emails once and cannot be sent again", async () => {
  const { body } = await postOrder(ctx.base, orderForm());
  ctx.mailLog.length = 0;
  await tap("ready", body.orderCode, "r1");
  await postWebhook(ctx.base, { message: { chat: { id: 42 }, text: "/skip" } });
  await until(() => customerMails().length === 1);
  assert.match(customerMails()[0].subject, /is ready/);

  await tap("ready", body.orderCode, "r2");
  await until(() => answers().some((text) => text.includes("already been deleted")));
  assert.equal(customerMails().length, 1);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM order_notices WHERE order_code = ? AND kind = 'ready'").get(body.orderCode).n, 1);
});
