const Organization = require("../models/Organization");

// API areas each organization feature switch controls. CRM, tickets, the assistant and
// the academy modules check their own switch inside their routers.
const FEATURE_PATHS = {
  // The /api/reports downloads are attendance reports (with leave counts).
  attendance: ["/api/attendance", "/api/biometric", "/api/reports"],
  leaves: ["/api/leaves", "/api/leave-policy"],
  timeTracking: ["/api/timetracking"],
  tasks: ["/api/tasks"],
  projects: ["/api/projects"],
  departments: ["/api/departments"],
  classes: ["/api/classes"],
  chat: ["/api/chat"],
  mcq: ["/api/mcq"],
};
const LABELS = {
  attendance: "Attendance", leaves: "Leave", timeTracking: "Time Tracking", tasks: "Tasks", projects: "Projects",
  departments: "Departments", classes: "Classes", chat: "Chat", mcq: "MCQ",
};

function featureFor(url) {
  const path = String(url).split("?")[0];
  return Object.keys(FEATURE_PATHS).find((feature) => FEATURE_PATHS[feature].some((p) => path === p || path.startsWith(`${p}/`)));
}

// Read on every request, so switching a feature off takes effect on the next call.
async function disabledFeature(organizationId, url) {
  const feature = featureFor(url);
  if (!feature || !organizationId) return null;
  const org = await Organization.findById(organizationId).select("features").lean();
  return org?.features?.[feature] === false ? feature : null;
}

module.exports = { FEATURE_PATHS, LABELS, featureFor, disabledFeature };
