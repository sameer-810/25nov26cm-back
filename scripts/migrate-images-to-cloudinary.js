#!/usr/bin/env node
// Moves images and invoices that older versions stored on the server's disk
// (or linked from another host) to Cloudinary, and points the records at them.
//
//   node scripts/migrate-images-to-cloudinary.js           dry run, changes nothing
//   node scripts/migrate-images-to-cloudinary.js --apply   uploads and updates records
//
// Run it where the old files are (the server's working directory). Covers:
//   organizations.branding.logoUrl          /uploads/logo/... or an external https URL
//   organizationassets.signatureUrl/stampUrl /uploads/assets/...
//   reimbursements.invoice                  private-uploads/invoices or uploads
//
// Safe to re-run: each file gets a fixed Cloudinary id and is never uploaded
// twice, and records already on Cloudinary are skipped. Source files are never
// deleted. A record whose file no longer exists is reported and left unchanged.
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { client, rootFolder } = require("../utils/cloudinary");

const apply = process.argv.includes("--apply");
const cwd = process.cwd();
const summary = { migrated: 0, alreadyOnCloudinary: 0, missing: 0, failed: 0 };
const CLOUDINARY_URL = /^https:\/\/res\.cloudinary\.com\//;

// Resolves a stored "/uploads/<dir>/<name>" to a file, by base name only.
function localFile(url, dir) {
  if (typeof url !== "string" || !url.startsWith(`/uploads/${dir}/`)) return null;
  return path.join(cwd, "uploads", dir, path.basename(url));
}

async function upload(source, publicId, opts = {}) {
  const result = await client().uploader.upload(source, { public_id: publicId, overwrite: false, ...opts });
  return { url: result.secure_url, publicId: result.public_id };
}

async function step(label, fn) {
  try {
    const outcome = await fn();
    summary[outcome]++;
    if (outcome !== "alreadyOnCloudinary") console.log(`${outcome.padEnd(9)} ${label}`);
  } catch (err) {
    summary.failed++;
    console.log(`failed    ${label}: ${err.error?.message || err.message}`);
  }
}

// Migrates one image field. `apply` writes the record only after the upload.
async function migrateImage({ url, dir, label, folder, save }) {
  if (!url) return;
  await step(label, async () => {
    if (CLOUDINARY_URL.test(url)) return "alreadyOnCloudinary";
    let source = localFile(url, dir);
    let name;
    if (source) {
      if (!fs.existsSync(source)) return "missing";
      name = `legacy-${path.parse(source).name}`;
    } else if (/^https:\/\//.test(url)) {
      source = url;
      name = `legacy-${crypto.createHash("sha1").update(url).digest("hex").slice(0, 16)}`;
    } else {
      return "missing";
    }
    if (!apply) return "migrated";
    const stored = await upload(source, `${rootFolder()}/${folder}/${name}`);
    await save(stored);
    return "migrated";
  });
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required");
  client();
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection;

  const orgs = await db.collection("organizations").find({ "branding.logoUrl": { $nin: [null, ""] } }).project({ branding: 1 }).toArray();
  for (const org of orgs) {
    await migrateImage({
      url: org.branding.logoUrl, dir: "logo", label: `logo of organization ${org._id}`, folder: `orgs/${org._id}/logo`,
      save: (s) => db.collection("organizations").updateOne({ _id: org._id }, { $set: { "branding.logoUrl": s.url, "branding.logoPublicId": s.publicId } }),
    });
  }

  const assets = await db.collection("organizationassets").find({ $or: [{ signatureUrl: { $nin: [null, ""] } }, { stampUrl: { $nin: [null, ""] } }] }).toArray();
  for (const doc of assets) {
    for (const kind of ["signature", "stamp"]) {
      await migrateImage({
        url: doc[`${kind}Url`], dir: "assets", label: `${kind} of organization ${doc.organizationId}`, folder: `orgs/${doc.organizationId}/${kind}`,
        save: (s) => db.collection("organizationassets").updateOne({ _id: doc._id }, { $set: { [`${kind}Url`]: s.url, [`${kind}PublicId`]: s.publicId } }),
      });
    }
  }

  const claims = await db.collection("reimbursements").find({ invoice: { $type: "string", $ne: "" }, invoicePublicId: { $in: [null, ""] } }).project({ invoice: 1, organizationId: 1 }).toArray();
  for (const claim of claims) {
    const name = path.basename(claim.invoice);
    await step(`invoice of claim ${claim._id}`, async () => {
      const file = [path.join(cwd, "private-uploads", "invoices", name), path.join(cwd, "uploads", name)].find((p) => fs.existsSync(p));
      if (!file) return "missing";
      if (!apply) return "migrated";
      const stored = await upload(file, `${rootFolder()}/orgs/${claim.organizationId}/invoices/${name}`, { resource_type: "raw", type: "authenticated" });
      await db.collection("reimbursements").updateOne({ _id: claim._id }, { $set: { invoicePublicId: stored.publicId } });
      return "migrated";
    });
  }

  console.log(`\n${apply ? "Applied" : "Dry run"}:`, JSON.stringify(summary));
  if (!apply && summary.migrated) console.log("Re-run with --apply to upload these and update the records.");
  if (summary.missing) console.log("Missing files cannot be recovered here; those records keep their old value and the app shows a fallback until the image is uploaded again.");
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err.message);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
