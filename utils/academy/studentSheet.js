// Students as a spreadsheet: export every student this person can see, edit the file, import it back.
// Import only updates students who already exist, found by the Record ID column (the MongoDB _id),
// never by name, phone or User ID, so those can all be changed. New students join through Admission.
const ExcelJS = require("exceljs");
const User = require("../../models/User");
const { httpError, isObjectId } = require("../identity");
const { profileUpdate } = require("../profileFields");
const { logActivity } = require("../activityLogger");
const { studentScope, canEditStudents } = require("./studentAccess");

const RECORD_ID = "Record ID (do not edit)";
// [field, column]. Only these columns are ever written; anything else in the file is ignored.
const EDITABLE = [
  ["userId", "Student User ID"],
  ["firstName", "First Name"],
  ["lastName", "Last Name"],
  ["phone", "Phone"],
  ["studentWhatsapp", "Student WhatsApp"],
  ["parentWhatsapp", "Parent WhatsApp"],
  ["education", "Education"],
  ["location", "Location"],
  ["dateOfBirth", "Date of Birth"],
  ["gender", "Gender"],
  ["address", "Address"],
  ["alternatePhone", "Alternate Phone"],
  ["emergencyContactName", "Emergency Contact Name"],
  ["emergencyContactPhone", "Emergency Contact Phone"],
  ["joiningDate", "Joining Date"],
  ["status", "Status"],
];
// Shown for reference; changed elsewhere (login, Assign, Admission), so the import never reads them.
const READ_ONLY = ["Username (read only)", "Email (read only)", "Course (read only)", "Batches (read only)", "Teacher (read only)"];
const REQUIRED = [RECORD_ID, "Student User ID", "First Name", "Last Name"];
// Headers are matched by their letters alone, so "joining date", "Joining_Date" or a renamed
// "Record ID" column still count; these other names mean the same column.
const ALIASES = {
  id: RECORD_ID, recordid: RECORD_ID, mongoid: RECORD_ID, mongodbid: RECORD_ID, documentid: RECORD_ID,
  userid: "Student User ID", studentid: "Student User ID", studentcode: "Student User ID",
  name: "First Name", fullname: "First Name", surname: "Last Name",
  mobile: "Phone", phonenumber: "Phone", contact: "Phone", whatsapp: "Student WhatsApp",
  dob: "Date of Birth", dateofjoining: "Joining Date", doj: "Joining Date", active: "Status",
};
const letters = (header) => String(header).toLowerCase().replace(/\((do not edit|read only)\)/g, "").replace(/[^\p{L}\p{N}]/gu, "");
const KNOWN = new Map([RECORD_ID, ...EDITABLE.map(([, h]) => h), ...READ_ONLY].map((h) => [letters(h), h]));
const LABEL = Object.fromEntries(EDITABLE);
const PHONES = new Set(["phone", "studentWhatsapp", "parentWhatsapp", "alternatePhone", "emergencyContactPhone"]);
const ADMIN_ONLY = new Set(["userId", "status"]);
const PROFILE_KEYS = ["dateOfBirth", "gender", "address", "alternatePhone", "emergencyContactName", "emergencyContactPhone", "joiningDate"];
const MAX_ROWS = 3000;
const SELECT = `firstName lastName username email userId isActive course courseIds assignedTeacher ${EDITABLE.map(([k]) => k).filter((k) => k !== "status").join(" ")}`;

const isAdmin = (user) => ["superadmin", "org_admin"].includes(user.role);
const cell = (v) => (v === null || v === undefined ? "" : String(v).trim());
const fullName = (s) => `${s.firstName || ""} ${s.lastName === "-" ? "" : s.lastName || ""}`.trim();

async function visibleFilter(user) {
  const filter = { organizationId: user.organizationId, role: "student" };
  const scope = await studentScope(user);
  if (scope) filter._id = { $in: scope };
  return filter;
}

// `courseNames(student, batches)` gives the course labels the directory shows (routes/students.js).
async function exportWorkbook(user, courseNames) {
  const Batch = require("../../models/Batch");
  const students = await User.find(await visibleFilter(user)).select(SELECT)
    .populate("assignedTeacher", "firstName lastName").sort({ firstName: 1, lastName: 1 }).lean();
  const batches = await Batch.find({ organizationId: user.organizationId, isActive: true, students: { $in: students.map((s) => s._id) } })
    .select("batchName students courseId").lean();
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Students");
  sheet.columns = [RECORD_ID, ...EDITABLE.map(([, h]) => h), ...READ_ONLY].map((header) => ({ header, key: header, width: header === RECORD_ID ? 28 : 20 }));
  for (const s of students) {
    const own = batches.filter((b) => b.students.some((id) => String(id) === String(s._id)));
    const row = { [RECORD_ID]: String(s._id) };
    for (const [key, header] of EDITABLE) row[header] = key === "status" ? (s.isActive ? "Active" : "Inactive") : key === "lastName" && s.lastName === "-" ? "" : cell(s[key]);
    Object.assign(row, {
      "Username (read only)": s.username || "",
      "Email (read only)": s.email || "",
      "Course (read only)": courseNames(s, own).join(", "),
      "Batches (read only)": own.map((b) => b.batchName).join(", "),
      "Teacher (read only)": s.assignedTeacher ? fullName(s.assignedTeacher) : "",
    });
    sheet.addRow(row);
  }
  sheet.getRow(1).font = { bold: true };
  // Every cell as text, so Excel keeps leading zeros and long phone numbers as typed.
  sheet.eachRow((row) => row.eachCell((c) => { c.numFmt = "@"; }));
  return book;
}

function checkPhone(key, value) {
  const digits = value.replace(/\D/g, "").length;
  if (!/^[0-9+()\-.\s]+$/.test(value) || digits < 7 || digits > 15) throw httpError(400, `${LABEL[key]} "${value}" is not a valid phone number (7 to 15 digits)`);
}

// The changes one row asks for: only non-empty cells, cleaned and checked like Edit Member.
function wantedChanges(row, columns) {
  const set = {};
  for (const [key, header] of EDITABLE) {
    if (!columns.has(header)) continue;
    const value = cell(row[header]);
    if (!value) continue; // an empty cell never clears anything
    if (key === "status") {
      const word = value.toLowerCase();
      if (!["active", "inactive"].includes(word)) throw httpError(400, `Status "${value}" must be Active or Inactive`);
      set.isActive = word === "active";
    } else if (key === "userId") {
      if (value.length > 40) throw httpError(400, "Student User ID can be at most 40 characters");
      set.userId = value;
    } else if (PROFILE_KEYS.includes(key)) {
      if (PHONES.has(key)) checkPhone(key, value);
      Object.assign(set, profileUpdate({ [key]: value }, { skipEmpty: true }));
    } else {
      if (PHONES.has(key)) checkPhone(key, value);
      set[key] = value.slice(0, PHONES.has(key) ? 40 : 200);
    }
  }
  return set;
}

// The file's columns under their exported names, and the headers that match none of them.
function recognizeColumns(rows) {
  const mapping = new Map(); // file header → exported header
  const ignored = [];
  for (const header of Object.keys(rows[0])) {
    if (header === "row") continue;
    const key = letters(header);
    const known = KNOWN.get(key) || ALIASES[key];
    if (known && ![...mapping.values()].includes(known)) mapping.set(header, known);
    else if (!READ_ONLY.includes(header)) ignored.push(header);
  }
  const renamed = rows.map((row) => {
    const out = { row: row.row };
    for (const [header, known] of mapping) out[known] = row[header];
    return out;
  });
  return { rows: renamed, columns: new Set(mapping.values()), ignored };
}

// What a row changes, shown before saving: the exported column, the saved value and the new one.
function describe(student, update) {
  return Object.keys(update).map((k) => ({
    field: k === "isActive" ? "Status" : LABEL[k],
    from: k === "isActive" ? (student.isActive !== false ? "Active" : "Inactive") : cell(student[k]),
    to: k === "isActive" ? (update[k] ? "Active" : "Inactive") : String(update[k]),
  }));
}

// rows: [{ row: spreadsheet line, [column]: value }]. dryRun reports without saving: the preview.
async function importStudentSheet({ user, rows: fileRows, dryRun, ip }) {
  if (!isAdmin(user) && !canEditStudents(user)) throw httpError(403, "Ask your admin for the Edit Students permission");
  if (!Array.isArray(fileRows) || !fileRows.length) throw httpError(400, "The file has no student rows");
  if (fileRows.length > MAX_ROWS) throw httpError(400, `Import up to ${MAX_ROWS} students at a time`);
  const { rows, columns, ignored } = recognizeColumns(fileRows);
  const missing = REQUIRED.filter((h) => !columns.has(h));
  if (missing.length) throw httpError(400, `This isn't an exported student file: missing column${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`);

  const report = { total: rows.length, valid: 0, updated: 0, unchanged: 0, changes: [], unmatched: [], duplicates: [], failed: [], ignored };
  const ids = [...new Set(rows.map((r) => cell(r[RECORD_ID])).filter(isObjectId))];
  const visible = await visibleFilter(user);
  const found = await User.find({ ...visible, _id: { $in: ids } }).select(SELECT).lean();
  const byId = new Map(found.map((s) => [String(s._id), s]));
  // A row whose Record ID was lost is still the same student when exactly one visible student has its Student User ID.
  // A student who already has a row (by Record ID) is never that student: their ID in the database may be about to change.
  const lostIds = rows.filter((r) => !cell(r[RECORD_ID]) && cell(r["Student User ID"])).map((r) => cell(r["Student User ID"]));
  const byUserId = new Map();
  if (lostIds.length) {
    for (const s of await User.find({ ...visible, userId: { $in: lostIds }, _id: { $nin: ids } }).select(SELECT).lean()) byUserId.set(s.userId, byUserId.has(s.userId) ? null : s);
  }
  // Students whose rows give them another Student User ID release their current one for the rest of the sheet.
  const releasing = rows.flatMap((r) => {
    const s = byId.get(cell(r[RECORD_ID]));
    const next = cell(r["Student User ID"]);
    return s && next && next !== (s.userId || "") ? [s._id] : [];
  });
  const seenIds = new Map();
  const userIdRows = new Map(); // final Student User ID → row that claims it

  const planned = [];
  for (const [index, row] of rows.entries()) {
    const line = Number(row.row) || index + 2;
    const name = `${cell(row["First Name"])} ${cell(row["Last Name"])}`.trim();
    let id = cell(row[RECORD_ID]);
    let matchedBy = "";
    try {
      if (!id) {
        const match = byUserId.get(cell(row["Student User ID"]));
        if (!match) {
          report.unmatched.push({ row: line, name, reason: cell(row["Student User ID"]) && byUserId.has(cell(row["Student User ID"]))
            ? `Record ID is empty and more than one student has Student User ID ${cell(row["Student User ID"])}: export again to get the Record ID`
            : "Record ID is empty and no student has this Student User ID: a new student joins through Admission, not this file" });
          continue;
        }
        id = String(match._id);
        byId.set(id, match);
        matchedBy = `matched by Student User ID ${match.userId}`;
      }
      if (!isObjectId(id)) throw httpError(400, `Record ID "${id}" is not valid: it must not be edited`);
      if (seenIds.has(id)) { report.duplicates.push({ row: line, name, reason: `Same student as row ${seenIds.get(id)}` }); continue; }
      seenIds.set(id, line);
      const student = byId.get(id);
      if (!student) { report.unmatched.push({ row: line, name, reason: "No student you can see in your organization has this Record ID" }); continue; }
      const set = wantedChanges(row, columns);
      const fields = Object.keys(set).filter((k) => String(set[k]) !== String(k === "isActive" ? student.isActive !== false : student[k] ?? ""));
      const adminOnly = fields.filter((k) => ADMIN_ONLY.has(k === "isActive" ? "status" : k));
      if (adminOnly.length && !isAdmin(user)) throw httpError(403, `Only an admin can change ${adminOnly.map((k) => (k === "isActive" ? "Status" : LABEL[k])).join(" and ")}`);
      const finalUserId = fields.includes("userId") ? set.userId : student.userId;
      if (finalUserId) {
        const other = userIdRows.get(finalUserId);
        if (other) { report.duplicates.push({ row: line, name, reason: `Student User ID ${finalUserId} is also used in row ${other}` }); continue; }
        userIdRows.set(finalUserId, line);
      }
      if (fields.includes("userId")) {
        const taken = await User.findOne({ organizationId: user.organizationId, userId: set.userId, _id: { $nin: [student._id, ...releasing] } }).select("firstName lastName").lean();
        if (taken) throw httpError(409, `Student User ID ${set.userId} is already used by ${fullName(taken)}`);
      }
      report.valid += 1;
      if (!fields.length) { report.unchanged += 1; continue; }
      const update = Object.fromEntries(fields.map((k) => [k, set[k]]));
      const values = describe(student, update);
      report.changes.push({ row: line, name: fullName(student), fields: values.map((v) => v.field), values, ...(matchedBy ? { note: matchedBy } : {}) });
      planned.push({ line, student, update });
    } catch (err) {
      if (!err.statusCode && !err.status) throw err;
      report.failed.push({ row: line, name, message: err.message });
    }
  }
  if (dryRun) return report;

  // Student User IDs that move between students (a swap, a renumbered run) are first parked on a value
  // nobody holds, so each final value is free by the time it is written, whatever the row order.
  const moving = planned.filter(({ update }) => update.userId);
  for (const { student } of moving) await User.updateOne({ _id: student._id, organizationId: user.organizationId, role: "student" }, { $set: { userId: `~${student._id}` } });

  for (const { line, student, update } of planned) {
    try {
      // Deactivating signs the student out everywhere, as Edit Member does. Nothing else of the account changes.
      const signOut = update.isActive === false && student.isActive !== false ? { $inc: { tokenVersion: 1 } } : {};
      await User.updateOne({ _id: student._id, organizationId: user.organizationId, role: "student" }, { $set: update, ...signOut });
      report.updated += 1;
      const idChange = update.userId ? `; User ID ${student.userId || "(none)"} → ${update.userId}` : "";
      await logActivity(user._id, user.organizationId, "student_sheet_updated",
        `${fullName(student)} (${student.userId || student.username}) updated from Excel: ${Object.keys(update).map((k) => (k === "isActive" ? "Status" : LABEL[k])).join(", ")}${idChange}`.slice(0, 1000), ip);
    } catch (err) {
      const message = err.code === 11000 ? `Student User ID ${update.userId} is already used` : err.message;
      if (update.userId) await User.updateOne({ _id: student._id, userId: `~${student._id}` }, { $set: { userId: student.userId || "" } }).catch(() => {});
      report.changes = report.changes.filter((c) => c.row !== line);
      report.failed.push({ row: line, name: fullName(student), message });
    }
  }
  return report;
}

module.exports = { exportWorkbook, importStudentSheet, RECORD_ID, REQUIRED, EDITABLE };
