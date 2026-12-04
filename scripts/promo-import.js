// Loads the owner's list of promo codes: node scripts/promo-import.js codes.csv [--dry-run]
// Columns: code, person, expiry (YYYY-MM-DD, blank = never), uses (blank = 1). Uses already spent are never reset.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { importCodes, initPromo, parseCodesCsv } from "../lib/promo.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error("Usage: node scripts/promo-import.js codes.csv [--dry-run]");
  process.exit(2);
}

const { rows, problems } = parseCodesCsv(fs.readFileSync(file, "utf8"));
if (problems.length) {
  console.error(`Nothing was imported. Fix these first:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
if (flag === "--dry-run") {
  console.log(`${rows.length} codes look fine; nothing was written.`);
  process.exit(0);
}
const db = new Database(path.join(process.env.DATA_DIR || path.join(root, "data"), "orders.db"));
initPromo(db);
console.log(`${importCodes(db, rows)} codes imported.`);
