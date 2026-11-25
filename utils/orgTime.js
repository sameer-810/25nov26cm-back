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

async function getOrgToday(organizationId, now = new Date()) {
  return todayInZone(await getOrgTimezone(organizationId), now);
}

module.exports = { getOrgTimezone, getOrgToday };
