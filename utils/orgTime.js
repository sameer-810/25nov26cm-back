const AttendancePolicy = require("../models/AttendancePolicy");
const Organization = require("../models/Organization");
const { isValidTimezone, todayInZone } = require("./dates");

// The organization's calendar time zone: its own setting, else its oldest active
// attendance session's (organizations set up before the setting moved), else UTC.
async function getOrgTimezone(organizationId) {
  if (!organizationId) return "UTC";
  const org = await Organization.findById(organizationId).select("timezone").lean();
  if (org && isValidTimezone(org.timezone)) return org.timezone;
  const policy = await AttendancePolicy.findOne({ organizationId, isActive: true })
    .select("timezone")
    .sort({ createdAt: 1 })
    .lean();
  return policy && isValidTimezone(policy.timezone) ? policy.timezone : "UTC";
}

// Sessions keep their own copy of the zone. The organization's setting is the authority, so a session
// that still carries an older zone (set before the organization chose one) is brought into line; this
// is what makes the check-in clock strings, dates and late marking agree with the portal's clock.
async function alignPolicyZones(organizationId) {
  const org = await Organization.findById(organizationId).select("timezone").lean();
  if (!org || !isValidTimezone(org.timezone)) return;
  await AttendancePolicy.updateMany({ organizationId, timezone: { $ne: org.timezone } }, { $set: { timezone: org.timezone } });
}

async function getOrgToday(organizationId, now = new Date()) {
  return todayInZone(await getOrgTimezone(organizationId), now);
}

module.exports = { alignPolicyZones, getOrgTimezone, getOrgToday };
