#!/usr/bin/env node
// Read-only report of user accounts that share an email address, compared
// case-insensitively and ignoring surrounding spaces. It changes nothing.
//
//   node scripts/report-duplicate-emails.js
//
// Why: emails are now stored lowercase and new duplicates are refused, but old
// data may already contain duplicates. A unique index can only be added after
// they are resolved by hand (rename, deactivate or merge the accounts).
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const mongoose = require("mongoose");

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required");
  await mongoose.connect(process.env.MONGODB_URI);
  const users = mongoose.connection.collection("users");

  const groups = await users.aggregate([
    { $match: { email: { $type: "string", $ne: "" } } },
    { $group: {
      _id: { $toLower: { $trim: { input: "$email" } } },
      count: { $sum: 1 },
      accounts: { $push: { id: "$_id", username: "$username", role: "$role", organizationId: "$organizationId", isActive: "$isActive", createdAt: "$createdAt" } },
    } },
    { $match: { count: { $gt: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]).toArray();

  if (groups.length === 0) {
    console.log("No duplicate email addresses found. A unique index on users.email is safe to add.");
  } else {
    console.log(`${groups.length} email address(es) are used by more than one account:\n`);
    for (const group of groups) {
      console.log(`${group._id}  (${group.count} accounts)`);
      for (const a of group.accounts) {
        console.log(`  - ${a.id}  username=${a.username}  role=${a.role}  org=${a.organizationId || "-"}  active=${a.isActive}  created=${a.createdAt ? new Date(a.createdAt).toISOString() : "-"}`);
      }
      console.log("");
    }
    console.log("Resolve these manually, then re-run until the report is empty.");
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err.message);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
