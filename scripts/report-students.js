#!/usr/bin/env node
// Read-only: for every database (shared and dedicated) counts the students and what deleting them all would remove.
//   node scripts/report-students.js
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const mongoose = require("mongoose");

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);
  const tenancy = require("../utils/tenancy");
  await tenancy.startTenancy();
  const User = require("../models/User");
  const Organization = require("../models/Organization");
  const { studentImpact } = require("../utils/studentPurge");
  await tenancy.eachDatabase(async () => {
    const students = await User.find({ role: "student" }).select("_id organizationId").lean();
    if (!students.length) return;
    const byOrg = new Map();
    for (const s of students) byOrg.set(String(s.organizationId), [...(byOrg.get(String(s.organizationId)) || []), s._id]);
    for (const [orgId, ids] of byOrg) {
      const org = await Organization.findById(orgId).select("name").lean().catch(() => null);
      const totals = new Map();
      for (const id of ids) for (const i of await studentImpact(id)) totals.set(i.label, (totals.get(i.label) || 0) + i.count);
      console.log(`\n${org?.name || "?"} (${orgId}): ${ids.length} students`);
      for (const [label, count] of totals) console.log(`  ${label}: ${count}`);
    }
  }, "report");
  process.exit(0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
