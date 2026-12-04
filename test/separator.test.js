import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { configFromEnv, runOnce } from "../agent/print-agent.js";
import { separatorPdf } from "../agent/separator.js";
import { isolateEnvironment, orderForm, postOrder, postWebhook, startFakeTelegram, startServer, until } from "./helpers.js";

const fake = await startFakeTelegram();
isolateEnvironment({ TELEGRAM_API_BASE: fake.url, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "42", PRINT_AGENT_TOKEN: "agent-secret" });

// A stand-in for `lp` that keeps every file it is given, in order, together with its arguments.
const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), "printpoint-sep-"));
const fakeLp = path.join(toolDir, "lp");
fs.writeFileSync(fakeLp, `#!/bin/sh
n=$(ls "${toolDir}"/sent-*.pdf 2>/dev/null | wc -l)
if [ -f "${toolDir}/fail-separator" ] && [ "$n" -eq 0 ]; then echo "printer offline" >&2; exit 1; fi
for last; do :; done
cp "$last" "${toolDir}/sent-$n.pdf"
echo "$@" >> "${toolDir}/args.log"
`, { mode: 0o755 });
const sent = () => fs.readdirSync(toolDir).filter((name) => name.startsWith("sent-")).sort();
const argLines = () => (fs.existsSync(path.join(toolDir, "args.log")) ? fs.readFileSync(path.join(toolDir, "args.log"), "utf8").trim().split("\n") : []);
const clearLp = () => {
  for (const name of fs.readdirSync(toolDir)) if (/^(sent-|args\.log|fail-)/.test(name)) fs.rmSync(path.join(toolDir, name));
};
const text = (file) => execFileSync("pdftotext", ["-layout", file, "-"]).toString();

let ctx;
const base = () => ({ PRINT_SERVER: ctx.base, PRINT_AGENT_TOKEN: "agent-secret", PRINTER: "Brother", LP_COMMAND: fakeLp });
before(async () => {
  ctx = await startServer();
  ctx.db.prepare("INSERT INTO paper_tray (id, loaded, remaining, alert_level) VALUES (1, 100, 100, 0)").run();
});
after(() => {
  ctx.server.close();
  fake.server.close();
});

async function queue() {
  const { body } = await postOrder(ctx.base, orderForm({ copies: "4", email: "private.person@example.test", phone: "+352 600 000 000", location: "Room 2.15" }));
  const seen = fake.callsTo("answerCallbackQuery").length;
  await postWebhook(ctx.base, { callback_query: { id: `cb-${body.orderCode}`, data: `print:${body.orderCode}`, message: { chat: { id: 42 } } } });
  await until(() => fake.callsTo("answerCallbackQuery").length > seen);
  return body.orderCode;
}

test("the separator is a one-page A4 PDF with the order code and size, and nothing else", () => {
  const file = path.join(toolDir, "check.pdf");
  fs.writeFileSync(file, separatorPdf({ orderCode: "QP-F3BB53", copies: 5, pages: 1 }));
  const info = execFileSync("pdfinfo", [file]).toString();
  assert.match(info, /Pages:\s+1/);
  assert.match(info, /Page size:\s+595 x 842/);
  const words = text(file);
  assert.match(words, /QP-F3BB53/);
  assert.match(words, /5 copies x 1 page/);
  assert.doesNotMatch(words, /@|\+\d|room|email/i);
});

test("odd input is cleaned and singular/plural wording is right", () => {
  const file = path.join(toolDir, "odd.pdf");
  fs.writeFileSync(file, separatorPdf({ orderCode: "qp-1)(\\x", copies: 1, pages: 2 }));
  assert.match(text(file), /QP-1X/);
  assert.match(text(file), /1 copy x 2 pages/);
  fs.writeFileSync(file, separatorPdf({ orderCode: "", copies: undefined, pages: undefined }));
  assert.match(text(file), /ORDER/);
});

test("the agent prints the separator first, then the copies, and the paper count includes the extra sheet", async () => {
  clearLp();
  const code = await queue();
  assert.equal(await runOnce(configFromEnv(base())), "printed");

  const lines = argLines();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /-d Brother -n 1 .*separator\.pdf$/);
  assert.match(lines[1], /-d Brother -n 4 .*job\.pdf$/);
  assert.match(text(path.join(toolDir, sent()[0])), new RegExp(code));
  assert.doesNotMatch(text(path.join(toolDir, sent()[0])), /private\.person|600 000|2\.15/);

  await until(() => ctx.db.prepare("SELECT remaining FROM paper_tray WHERE id = 1").get().remaining === 95);
});

test("PRINT_SEPARATOR=off prints only the order", async () => {
  clearLp();
  await queue();
  assert.equal(await runOnce(configFromEnv({ ...base(), PRINT_SEPARATOR: "off" })), "printed");
  assert.equal(argLines().length, 1);
  assert.match(argLines()[0], /-n 4 /);
});

test("if the separator cannot be printed, the order is not printed and the job is reported failed", async () => {
  clearLp();
  const code = await queue();
  fs.writeFileSync(path.join(toolDir, "fail-separator"), "");
  assert.equal(await runOnce(configFromEnv(base())), "failed");
  assert.equal(argLines().length, 0);
  assert.equal(ctx.db.prepare("SELECT print_status FROM orders WHERE order_code = ?").get(code).print_status, "failed");
});
