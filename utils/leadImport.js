const Enquiry = require("../models/Enquiry");
const Course = require("../models/Course");
const User = require("../models/User");
const { findDuplicate, phoneKey } = require("./leads");
const { nextAssignee } = require("./leadRotation");
const { createNotification } = require("./notifier");
const { httpError, isValidEmail, normalizeEmail } = require("./identity");
const { isValidDateString } = require("./dates");

const SOURCES = Enquiry.schema.path("source").enumValues;
const MAX_IMPORT = 1000;
const text = (value, label, max) => {
  const s = String(value ?? "").trim();
  if (s.length > max) throw httpError(400, `${label} is longer than ${max} characters`);
  return s;
};

// Rows arrive already mapped to our fields by the browser (column mapping happens there):
// { name, phone, email, source, course, assignedTo (username or email), nextFollowUpDate, note }.
// Each row is checked on its own, so one bad row can't stop the rest. With dryRun nothing is
// written and the same report comes back, which is the preview.
async function importLeads({ user, rows, label = "", dryRun = false, allowedAssignees }) {
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "No rows to import");
  if (rows.length > MAX_IMPORT) throw httpError(400, `Import up to ${MAX_IMPORT} rows at a time`);
  const { organizationId } = user;
  const importLabel = text(label, "Import label", 120);
  const courses = await Course.find({ organizationId, isActive: true }).select("title").lean();
  const courseByTitle = new Map(courses.map((c) => [c.title.trim().toLowerCase(), c._id]));
  const staff = await User.find({ organizationId, isActive: true, role: { $in: ["org_admin", "manager", "teacher", "employee"] } }).select("username email").lean();
  const staffBy = new Map(staff.flatMap((p) => [[p.username.toLowerCase(), p._id], [String(p.email || "").toLowerCase(), p._id]]));

  const seen = new Map();
  const report = { created: 0, valid: 0, duplicates: [], failed: [], assigned: 0 };
  for (const [index, row] of rows.entries()) {
    const line = index + 2; // spreadsheet row number, after the header row
    try {
      const name = text(row.name, "Name", 120);
      if (!name) throw httpError(400, "Name is missing");
      const phone = text(row.phone, "Phone", 40);
      const email = row.email ? normalizeEmail(row.email) : "";
      if (email && !isValidEmail(email)) throw httpError(400, `"${row.email}" isn't a valid email`);
      if (!phone && !email) throw httpError(400, "A phone number or email is required");
      if (phone && phoneKey(phone).length < 7) throw httpError(400, `"${phone}" doesn't look like a phone number`);
      const source = row.source ? String(row.source).trim().toLowerCase().replace(/[\s-]+/g, "_") : "import";
      if (!SOURCES.includes(source)) throw httpError(400, `Unknown source "${row.source}"`);
      let courseId;
      if (row.course) {
        courseId = courseByTitle.get(String(row.course).trim().toLowerCase());
        if (!courseId) throw httpError(400, `No course is called "${row.course}"`);
      }
      let assignedTo;
      if (row.assignedTo) {
        assignedTo = staffBy.get(String(row.assignedTo).trim().toLowerCase());
        if (!assignedTo) throw httpError(400, `Nobody in the CRM is "${row.assignedTo}"`);
        if (allowedAssignees && !allowedAssignees.some((id) => String(id) === String(assignedTo))) throw httpError(400, `"${row.assignedTo}" isn't in your team`);
      }
      const nextFollowUpDate = row.nextFollowUpDate ? String(row.nextFollowUpDate).trim() : "";
      if (nextFollowUpDate && !isValidDateString(nextFollowUpDate)) throw httpError(400, `Follow-up date "${row.nextFollowUpDate}" must be YYYY-MM-DD`);

      const keys = [phoneKey(phone), email].filter(Boolean);
      const inFile = keys.map((k) => seen.get(k)).find(Boolean);
      if (inFile) { report.duplicates.push({ row: line, name, matches: `row ${inFile} of this file` }); continue; }
      const existing = await findDuplicate(organizationId, { phone, email });
      if (existing) { report.duplicates.push({ row: line, name, matches: existing.name, existingId: existing._id }); continue; }
      keys.forEach((k) => seen.set(k, line));
      report.valid += 1;
      if (dryRun) continue;

      // Imported leads follow the usual assignment: the file's choice, otherwise the round-robin.
      const assignee = assignedTo || await nextAssignee(organizationId);
      const enquiry = await Enquiry.create({
        organizationId, name, phone, email, source, courseId, nextFollowUpDate,
        assignedTo: assignee || undefined,
        ...(importLabel ? { campaign: { name: importLabel } } : {}),
        notes: row.note ? [{ body: text(row.note, "Note", 2000), kind: "note", authorId: user._id, authorName: `${user.firstName || ""} ${user.lastName || ""}`.trim() }] : [],
        createdBy: user._id,
      });
      report.created += 1;
      if (assignee) {
        report.assigned += 1;
        await createNotification(assignee, organizationId, "enquiry", "New lead assigned to you", enquiry.name, enquiry._id);
      }
    } catch (err) {
      report.failed.push({ row: line, name: String(row?.name || ""), message: err.message });
    }
  }
  return report;
}

module.exports = { importLeads, MAX_IMPORT };
