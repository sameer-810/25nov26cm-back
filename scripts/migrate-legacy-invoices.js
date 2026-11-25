#!/usr/bin/env node
// Moves reimbursement invoices that were stored in the publicly served uploads
// folder into the private invoices folder.
//
//   node scripts/migrate-legacy-invoices.js                 dry run, changes nothing
//   node scripts/migrate-legacy-invoices.js --apply         copies files to private-uploads/invoices
//   node scripts/migrate-legacy-invoices.js --apply --remove-legacy
//                                                           also deletes the public copy after the
//                                                           private copy is verified (same size)
//
// Files are copied, never overwritten. Nothing is removed unless
// --remove-legacy is given AND the copy has been verified.
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const apply = process.argv.includes("--apply");
const removeLegacy = process.argv.includes("--remove-legacy");
const legacyDir = path.join(process.cwd(), "uploads");
const privateDir = path.join(process.cwd(), "private-uploads", "invoices");

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required");
  await mongoose.connect(process.env.MONGODB_URI);
  const claims = mongoose.connection.collection("reimbursements");

  if (apply) fs.mkdirSync(privateDir, { recursive: true });

  const names = await claims.distinct("invoice", { invoice: { $type: "string", $ne: "" } });
  const summary = { checked: names.length, alreadyPrivate: 0, copied: 0, removedLegacy: 0, missing: 0, failed: 0 };

  for (const raw of names) {
    const name = path.basename(raw); // never trust a stored path
    const legacy = path.join(legacyDir, name);
    const target = path.join(privateDir, name);

    if (fs.existsSync(target)) {
      summary.alreadyPrivate++;
    } else if (!fs.existsSync(legacy)) {
      summary.missing++;
      console.log(`missing   ${name}`);
      continue;
    } else if (apply) {
      try {
        fs.copyFileSync(legacy, target, fs.constants.COPYFILE_EXCL);
        summary.copied++;
        console.log(`copied    ${name}`);
      } catch (err) {
        summary.failed++;
        console.log(`failed    ${name}: ${err.message}`);
        continue;
      }
    } else {
      summary.copied++;
      console.log(`would copy ${name}`);
      continue;
    }

    if (apply && removeLegacy && fs.existsSync(legacy) && fs.existsSync(target)) {
      if (fs.statSync(legacy).size === fs.statSync(target).size) {
        fs.unlinkSync(legacy);
        summary.removedLegacy++;
        console.log(`removed   public copy of ${name}`);
      } else {
        console.log(`kept      public copy of ${name} (size mismatch)`);
      }
    }
  }

  console.log(`\n${apply ? "Applied" : "Dry run"}:`, JSON.stringify(summary));
  if (!apply) console.log("Re-run with --apply to copy the files.");
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err.message);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
