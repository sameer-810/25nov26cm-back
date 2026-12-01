const User = require("../models/User");
const Role = require("../models/Role");
const Department = require("../models/Department");
const { createMember } = require("./members");
const { findAcrossDatabases } = require("./tenancy");
const { normalizeEmail, httpError } = require("./identity");
const { isSystemRole } = require("./roles");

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
async function importMembers({ user, rows, dryRun = false }) {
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

module.exports = { importMembers, MAX_IMPORT };
