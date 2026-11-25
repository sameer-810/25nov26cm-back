const Organization = require("../models/Organization");
const User = require("../models/User");
const { createNotification } = require("./notifier");
const { can } = require("./permissions");

const CRM_ROLES = ["manager", "teacher", "employee", "org_admin"];

// People who can take a lead right now: active, in the CRM, and (unless an admin) given CRM access.
async function eligible(organizationId, ids) {
  const people = await User.find({ _id: { $in: ids }, organizationId, isActive: true, role: { $in: CRM_ROLES } }).select("role toolAccess revokedAccess access").lean();
  const ok = new Set(people.filter((p) => can(p, "crm")).map((p) => String(p._id)));
  return ids.filter((id) => ok.has(String(id)));
}

// The next person in turn, or null when rotation is off or nobody can take leads.
// The cursor moves with an atomic $inc, so two leads arriving together go to two people.
async function nextAssignee(organizationId) {
  const org = await Organization.findOneAndUpdate(
    { _id: organizationId, "leadRotation.enabled": true, "leadRotation.members.0": { $exists: true } },
    { $inc: { "leadRotation.cursor": 1 } },
    { new: false, projection: { leadRotation: 1 } },
  ).lean();
  if (!org) return null;
  const members = await eligible(organizationId, org.leadRotation.members || []);
  if (!members.length) return null;
  // Members who can no longer take leads are skipped without breaking the order of the rest.
  const all = org.leadRotation.members.map(String);
  for (let step = 0; step < all.length; step += 1) {
    const candidate = all[(org.leadRotation.cursor + step) % all.length];
    if (members.some((m) => String(m) === candidate)) return candidate;
  }
  return null;
}

async function assignByRotation(enquiry) {
  const assignee = await nextAssignee(enquiry.organizationId);
  if (!assignee) return null;
  enquiry.assignedTo = assignee;
  await createNotification(assignee, enquiry.organizationId, "enquiry", "New lead assigned to you", enquiry.name, enquiry._id);
  return assignee;
}

module.exports = { nextAssignee, assignByRotation, eligible };
