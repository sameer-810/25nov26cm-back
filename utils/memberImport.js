const User = require("../models/User");
const Role = require("../models/Role");
const Department = require("../models/Department");
const { createMember, biometricIdFrom, assertBiometricIdAvailable } = require("./members");
const { findAcrossDatabases } = require("./tenancy");
const { normalizeEmail, httpError } = require("./identity");
const { isSystemRole } = require("./roles");
const { profileUpdate, PROFILE_FIELDS } = require("./profileFields");

const MAX_IMPORT = 500;
const ROLE_WORDS = { admin: "org_admin", "org admin": "org_admin", staff: "employee" };
const STATUS = { active: true, inactive: false, yes: true, no: false };
// The Location column on Members: Default follows the organization, the others override it.
const LOCATION = { default: null, "": null, required: true, yes: true, "not required": false, no: false };

const REQUIRED = { firstName: "First name", lastName: "Last name", username: "Username", email: "Email", role: "Role" };
const cell = (value) => String(value ?? "").trim();
const lower = (value) => cell(value).toLowerCase();

// Rows arrive mapped to member fields by the browser, as the lead import does:
// { firstName, lastName, username, email, role, password, phone, education, studentWhatsapp, userId,
//   parentWhatsapp, position, department, biometricId, status, location }.
// Every row goes through createMember, the same checks and defaults as Add Member. dryRun
// returns the same report without saving anything: the preview. The report never carries a password.
async function importMembers({ user, rows, dryRun = false, mode = "create" }) {
  if (mode === "update") return updateMembers({ user, rows, dryRun });
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "No rows to import");
  if (rows.length > MAX_IMPORT) throw httpError(400, `Import up to ${MAX_IMPORT} rows at a time`);
  const { organizationId } = user;
  const [roles, departments] = await Promise.all([
    Role.find({ organizationId }).select("roleName").lean(),
    Department.find({ organizationId, isActive: true }).select("departmentName").lean(),
  ]);
  const customRole = new Map(roles.map((r) => [lower(r.roleName), r._id]));
  const departmentByName = new Map(departments.map((d) => [lower(d.departmentName), d._id]));

  const seen = new Map();
  const report = { total: rows.length, valid: 0, created: 0, duplicates: [], failed: [] };
  for (const [index, row] of rows.entries()) {
    const line = index + 2; // spreadsheet row number, after the header row
    const name = `${cell(row.firstName)} ${cell(row.lastName)}`.trim();
    try {
      const username = lower(row.username);
      const email = normalizeEmail(row.email || "");
      const missing = Object.keys(REQUIRED).filter((f) => !cell(row[f])).map((f) => REQUIRED[f]);
      if (missing.length) throw httpError(400, `Missing ${missing.join(", ")}`);

      const roleWord = lower(row.role).replace(/[\s-]+/g, " ");
      const system = ROLE_WORDS[roleWord] || roleWord.replace(/ /g, "_");
      const roleInput = customRole.has(roleWord) ? { roleId: customRole.get(roleWord) } : { role: system };
      if (!roleInput.roleId && !isSystemRole(system)) throw httpError(400, `Unknown role "${cell(row.role)}"`);

      let departmentId;
      if (cell(row.department)) {
        departmentId = departmentByName.get(lower(row.department));
        if (!departmentId) throw httpError(400, `No department is called "${cell(row.department)}"`);
      }
      const isActive = cell(row.status) ? STATUS[lower(row.status)] : true;
      if (isActive === undefined) throw httpError(400, `Status "${cell(row.status)}" must be Active or Inactive`);
      const location = LOCATION[lower(row.location)];
      if (location === undefined) throw httpError(400, `Location "${cell(row.location)}" must be Default, Required or Not required`);

      const userId = cell(row.userId);
      const inFile = seen.get(username) || seen.get(email) || (userId && seen.get(`id:${userId}`));
      if (inFile) { report.duplicates.push({ row: line, name, reason: `Same username, email or User ID as row ${inFile}` }); continue; }
      seen.set(username, line);
      seen.set(email, line);
      if (userId) seen.set(`id:${userId}`, line);
      const [byUsername] = await findAcrossDatabases("User", { username }, "_id");
      if (byUsername) { report.duplicates.push({ row: line, name, reason: `Username "${username}" is already taken` }); continue; }
      const [byEmail] = await findAcrossDatabases("User", { email }, "_id", { collation: { locale: "en", strength: 2 } });
      if (byEmail) { report.duplicates.push({ row: line, name, reason: `Email ${email} is already used` }); continue; }

      const input = {
        ...roleInput, username, email, departmentId,
        firstName: row.firstName, lastName: row.lastName, password: cell(row.password) || undefined,
        phone: row.phone, education: row.education, studentWhatsapp: row.studentWhatsapp, parentWhatsapp: row.parentWhatsapp,
        position: cell(row.position) || undefined, biometricId: row.biometricId,
      };
      const { user: created } = await createMember(user.role, organizationId, input, { dryRun, userId });
      report.valid += 1;
      if (dryRun) continue;
      if (!isActive || location !== null) {
        await User.updateOne({ _id: created._id }, { $set: { isActive, locationRestrictionEnabled: location } });
      }
      report.created += 1;
    } catch (err) {
      if (!err.statusCode && !err.status) throw err;
      report.failed.push({ row: line, name, message: err.message });
    }
  }
  return report;
}

// ---- Update mode: complete existing people's details from a sheet ----
//
// Each row is matched to one person of this organization by User ID, then email, then phone. Only
// non-empty cells are written, so a blank cell never wipes what the profile already holds; names,
// usernames, emails and roles are never changed here. Rows that match nobody, match more than one
// person, or repeat a person already matched earlier in the sheet are reported and skipped.
const UPDATABLE = ["firstName", "lastName", "phone", "education", "studentWhatsapp", "parentWhatsapp", "position", ...Object.keys(PROFILE_FIELDS)];
const MATCH_FIELDS = "firstName lastName username email userId phone role biometricId departmentId isActive " + UPDATABLE.join(" ");

async function matchPerson(organizationId, row) {
  const tries = [["userId", cell(row.userId)], ["email", normalizeEmail(row.email || "")], ["phone", cell(row.phone)]];
  for (const [field, value] of tries) {
    if (!value) continue;
    const found = await User.find({ organizationId, [field]: value, role: { $ne: "superadmin" } }).select(MATCH_FIELDS).limit(2)
      .collation(field === "email" ? { locale: "en", strength: 2 } : { locale: "simple" }).lean();
    if (found.length > 1) return { ambiguous: `${found.length} people share ${field === "userId" ? "User ID" : field} ${value}` };
    if (found.length === 1) return { person: found[0], by: field };
  }
  return { none: true };
}

async function updateMembers({ user, rows, dryRun }) {
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "No rows to import");
  if (rows.length > MAX_IMPORT) throw httpError(400, `Import up to ${MAX_IMPORT} rows at a time`);
  const { organizationId } = user;
  const departments = await Department.find({ organizationId, isActive: true }).select("departmentName").lean();
  const departmentByName = new Map(departments.map((d) => [lower(d.departmentName), d._id]));
  const report = { mode: "update", total: rows.length, valid: 0, updated: 0, unchanged: 0, changes: [], unmatched: [], duplicates: [], failed: [] };
  const matched = new Map();

  for (const [index, row] of rows.entries()) {
    const line = index + 2;
    const name = `${cell(row.firstName)} ${cell(row.lastName)}`.trim();
    try {
      if (!cell(row.userId) && !cell(row.email) && !cell(row.phone)) throw httpError(400, "Add a User ID, email or phone to find the person");
      const hit = await matchPerson(organizationId, row);
      if (hit.ambiguous) { report.duplicates.push({ row: line, name, reason: hit.ambiguous }); continue; }
      if (hit.none) { report.unmatched.push({ row: line, name, reason: "No one in your organization has this User ID, email or phone" }); continue; }
      const { person } = hit;
      const earlier = matched.get(String(person._id));
      if (earlier) { report.duplicates.push({ row: line, name, reason: `Same person as row ${earlier}` }); continue; }
      matched.set(String(person._id), line);

      const set = {};
      for (const field of ["firstName", "lastName", "position", "education"]) if (cell(row[field])) set[field] = cell(row[field]).slice(0, 200);
      for (const field of ["phone", "studentWhatsapp", "parentWhatsapp"]) if (cell(row[field])) set[field] = cell(row[field]).slice(0, 40);
      Object.assign(set, profileUpdate(row, { skipEmpty: true }));
      if (cell(row.department)) {
        const departmentId = departmentByName.get(lower(row.department));
        if (!departmentId) throw httpError(400, `No department is called "${cell(row.department)}"`);
        set.departmentId = departmentId;
      }
      if (cell(row.biometricId)) {
        set.biometricId = biometricIdFrom(row.biometricId);
        if (set.biometricId !== (person.biometricId || "")) await assertBiometricIdAvailable(set.biometricId, organizationId, person._id);
      }
      if (cell(row.status)) {
        const isActive = STATUS[lower(row.status)];
        if (isActive === undefined) throw httpError(400, `Status "${cell(row.status)}" must be Active or Inactive`);
        if (!isActive && String(person._id) === String(user._id)) throw httpError(400, "You cannot deactivate your own account");
        set.isActive = isActive;
      }
      const fields = Object.keys(set).filter((k) => String(set[k]) !== String(person[k] ?? ""));
      report.valid += 1;
      const who = `${person.firstName} ${person.lastName}`.trim() || person.username;
      if (!fields.length) { report.unchanged += 1; continue; }
      report.changes.push({ row: line, name: who, matchedBy: hit.by, fields });
      if (dryRun) continue;
      // Deactivating someone signs them out everywhere, as Edit Member does.
      const signOut = set.isActive === false && person.isActive !== false ? { $inc: { tokenVersion: 1 } } : {};
      await User.updateOne({ _id: person._id, organizationId }, { $set: Object.fromEntries(fields.map((k) => [k, set[k]])), ...signOut });
      report.updated += 1;
    } catch (err) {
      if (!err.statusCode && !err.status) throw err;
      report.failed.push({ row: line, name, message: err.message });
    }
  }
  return report;
}

module.exports = { importMembers, MAX_IMPORT };
