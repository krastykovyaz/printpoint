// Every promo redemption, newest first: node scripts/promo-report.js [--csv]
// Also per code: how many uses are left.
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { initPromo, listRedemptions, redemptionsCsv, redemptionsText } from "../lib/promo.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const db = new Database(path.join(process.env.DATA_DIR || path.join(root, "data"), "orders.db"), { fileMustExist: true });
initPromo(db);
const rows = listRedemptions(db);

if (process.argv.includes("--csv")) {
  process.stdout.write(redemptionsCsv(rows));
} else {
  console.log(redemptionsText(rows, rows.length));
  const codes = db.prepare("SELECT code, person, expires_at, max_uses, used_count FROM promo_codes ORDER BY code").all();
  if (codes.length) {
    console.log("\nCodes (used / allowed):");
    for (const c of codes) console.log(`${c.code} · ${c.used_count}/${c.max_uses}${c.expires_at ? ` · expires ${c.expires_at}` : ""}${c.person ? ` · ${c.person}` : ""}`);
  }
}
