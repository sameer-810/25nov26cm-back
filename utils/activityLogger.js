const ActivityLog = require("../models/ActivityLog");

async function logActivity(userId, organizationId, action, details, ipAddress) {
  try {
    await ActivityLog.create({
      userId,
      organizationId: organizationId || undefined,
      action,
      details: details || "",
      ipAddress: ipAddress || "",
    });
  } catch (e) {
    console.error("Activity log error:", e.message);
  }
}

module.exports = { logActivity };
