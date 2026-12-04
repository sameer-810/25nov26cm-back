const crypto = require("crypto");
const User = require("../models/User");
const FeeInvoice = require("../models/FeeInvoice");
const FeePayment = require("../models/FeePayment");
const StudentImport = require("../models/StudentImport");
const { createMember } = require("./members");
const { validatePassword } = require("./passwordValidator");
const { findAcrossDatabases, findManyAcrossDatabases } = require("./tenancy");
const { normalizeEmail, isValidEmail, httpError } = require("./identity");
const { isValidDateString } = require("./dates");
const { getOrgToday } = require("./orgTime");
const { reserveNumbers } = require("./academy/access");
const fees = require("./academy/fees");

const MAX_IMPORT = 500;
// Students imported without an email get one on a reserved domain that can never receive mail,
// so the admin can replace it later without anything being sent to a stranger.
const PLACEHOLDER_DOMAIN = "students.invalid";
const NO_EDUCATION = "Not provided";
const MAX_EXTRA = 30;

const cell = (value) => String(value ?? "").trim();
const digits = (value) => cell(value).replace(/\D/g, "");
const isPlaceholderEmail = (email) => String(email || "").endsWith(`@${PLACEHOLDER_DOMAIN}`);

// "₹ 25,000", "Rs.25000.50", "25000" → paise. Empty is null.
function paise(value, label) {
  const raw = cell(value).replace(/rs\.?|inr|₹|,|\s/gi, "");
  if (!raw) return null;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0) throw httpError(400, `${label} "${cell(value)}" is not an amount`);
  return Math.round(amount * 100);
}

// The sheet's status word, normalised. The word itself is kept on the invoice as written.
// Spelling slips seen in real sheets ("competed", "Bed Debts") are read as what they mean.
const STATUS_WORDS = {
  paid: "paid", "fully paid": "paid", completed: "paid", complete: "paid", competed: "paid", done: "paid", cleared: "paid",
  partial: "partial", "partially paid": "partial",
  unpaid: "unpaid", pending: "unpaid", due: "unpaid", "not paid": "unpaid",
  overdue: "overdue",
  "bad debts": "bad_debt", "bad debt": "bad_debt", "bed debts": "bad_debt", "bed debt": "bad_debt", "bad dept": "bad_debt", "written off": "bad_debt",
};
const STATUS_NAMES = { paid: "Paid", partial: "Partial", unpaid: "Unpaid", overdue: "Overdue", bad_debt: "Bad debt" };
const statusOf = (word) => STATUS_WORDS[word.toLowerCase().replace(/\s+/g, " ")] || "";

// YYYY-MM-DD, an ISO date, an Excel day number, or d/m/y or m/d/y. When both orders work
// (5/1/2026), it is read day first, as Indian sheets write it, and a warning says so.
function parseDate(value, label, warn) {
  const raw = cell(value);
  if (!raw) return "";
  if (isValidDateString(raw)) return raw;
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw) && isValidDateString(raw.slice(0, 10))) return raw.slice(0, 10);
  if (/^\d{5}(\.\d+)?$/.test(raw)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(raw)) * 86400000).toISOString().slice(0, 10);
  const m = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    const [day, month] = a > 12 || b <= 12 ? [a, b] : [b, a];
    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (isValidDateString(date)) {
      if (a <= 12 && b <= 12 && a !== b) warn(`${label} "${raw}" could be either order: read as day/month (${date})`);
      return date;
    }
  }
  warn(`${label} "${raw}" isn't a date, so it was left empty`);
  return "";
}

function splitName(name) {
  const [firstName, ...rest] = name.split(/\s+/);
  return { firstName, lastName: rest.join(" ") || "-" };
}

// name.surname plus the phone's last four digits, with a random ending if that is taken.
// Only for sheets with no Username column.
async function usernameFor(name, phone, taken) {
  const base = `${name.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "").slice(0, 30) || "student"}${digits(phone).slice(-4)}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = attempt ? `${base}${crypto.randomInt(100, 1000)}` : base;
    if (!taken.has(candidate) && !(await findAcrossDatabases("User", { username: candidate }, "_id")).length) return candidate;
  }
  throw httpError(409, "Couldn't find a free username, add one by hand");
}

// The fee record the row describes, or the reason there is none. Problems with the sheet's numbers
// never block the student and never change the sheet's amounts: they are listed for review.
function feePlan(row, warn) {
  const notes = [];
  let total; let received; let balance;
  try {
    total = paise(row.totalFees, "Total fees");
    received = paise(row.received, "Total received") ?? 0;
    balance = paise(row.balance, "Balance");
  } catch (err) {
    warn(`${err.message}, so no fee record was made`);
    return null;
  }
  const word = cell(row.paymentStatus);
  const status = word ? statusOf(word) : "";
  if (word && !status) warn(`Payment status "${word}" isn't one the app knows; it is kept as written`);
  if (!total) {
    if (received || word) warn("No Total fees, so no fee record was made");
    return null;
  }
  if (received > total) {
    warn(`Total received ${fees.formatMinor(received)} is more than Total fees ${fees.formatMinor(total)}, so no fee record was made`);
    return null;
  }
  const due = total - received;
  if (balance !== null && balance !== due) notes.push(`Sheet balance ${fees.formatMinor(balance)} isn't Total fees minus Total received (${fees.formatMinor(due)})`);
  if (status === "paid" && due) notes.push(`Status "${word}" but ${fees.formatMinor(due)} is still due`);
  if (["unpaid", "partial", "overdue", "bad_debt"].includes(status) && !due) notes.push(`Status "${word}" but nothing is due`);
  // "Pending" in academy sheets means money is still owed, often after a part payment; only a literal
  // Unpaid contradicts a received amount.
  if (["unpaid", "not paid"].includes(word.toLowerCase()) && received) notes.push(`Status "${word}" but ${fees.formatMinor(received)} was received`);
  return { total, received, status, sourceStatus: word, badDebt: status === "bad_debt" && due > 0, notes };
}

// Notes the status against the due date, once it is known, and reports every note as a warning.
function checkDue(plan, dueDate, today, warn) {
  if (!plan) return;
  const due = plan.total - plan.received;
  if (plan.status === "overdue" && due && dueDate >= today) plan.notes.push(`Status "${plan.sourceStatus}" but the balance is due on ${dueDate}, not before today`);
  if (["partial", "unpaid"].includes(plan.status) && due && dueDate < today) plan.notes.push(`Status "${plan.sourceStatus}" but the balance was due on ${dueDate}, so it shows as Overdue`);
  plan.notes.forEach(warn);
}

// The balance falls due on the Due date column, or else on the joining date. Without a Due date,
// a balance from before today is due today, so the import alone never makes it Overdue, unless the
// sheet itself says Overdue.
const dueDateOf = (given, joined, today, status) => given || (joined && (joined >= today || status === "overdue") ? joined : today);

async function createInvoice({ organizationId, student, name, course, plan, joined, dueDate, today, actorId, session }) {
  const [invoice] = await FeeInvoice.create([{
    organizationId, studentId: student._id, studentName: name, createdBy: actorId,
    invoiceKey: fees.formatInvoiceKey(await reserveNumbers(organizationId, "invoice")),
    title: (course ? `${course} fees` : "Course fees").slice(0, 150), amountMinor: plan.total, dueDate,
    paidMinor: plan.received, receiptCount: plan.received ? 1 : 0, notes: "Imported from Excel",
    imported: true, sourceStatus: plan.sourceStatus, badDebt: plan.badDebt, reviewNotes: plan.notes,
  }], { session });
  if (plan.received) {
    // The sheet gives one total received, not the payments behind it: it is kept as one opening
    // balance, dated the joining date (or the import date when there is none), marked as imported.
    await FeePayment.create([{
      organizationId, invoiceId: invoice._id, studentId: student._id, receiptKey: `${invoice.invoiceKey}-R1`,
      amountMinor: plan.received, date: joined && joined <= today ? joined : today, method: "other", imported: true,
      reference: "Excel import", notes: "Total received before the import (opening balance, not a recorded payment)", recordedBy: actorId,
    }], { session });
  }
}

// A student imported without a name carries their username as first name and "-" as last name.
const nameMissing = (person) => person.lastName === "-" && String(person.firstName || "").toLowerCase() === String(person.username || "").toLowerCase();

// The details a student sheet normally carries. A row missing one of them counts as an incomplete
// profile in the import report; email and education, which sheets rarely have, are listed but not counted.
const SHEET_DETAILS = ["Full name", "Contact", "Course", "Joining date"];
const noteMissing = (report, line, label, missing) => {
  if (!missing.length) return;
  report.incompleteRows.push({ row: line, name: label, missing });
  if (missing.some((m) => SHEET_DETAILS.includes(m))) report.incomplete += 1;
};

// Which details a profile still lacks, for the import report and the profile.
function missingDetails(person) {
  const missing = [];
  if (nameMissing(person)) missing.push("Full name");
  if (!person.phone && !person.studentWhatsapp) missing.push("Contact");
  if (!person.email || isPlaceholderEmail(person.email)) missing.push("Email");
  if (!person.course) missing.push("Course");
  if (!person.joiningDate) missing.push("Joining date");
  if (!person.education || person.education === NO_EDUCATION) missing.push("Current education");
  return missing;
}

// Rows arrive mapped by the browser: { row, username, password, name, phone, whatsapp, email, education,
// location, course, totalFees, received, balance, joiningDate, dueDate, paymentStatus, userId, extra }.
// A row is blocked only when nothing reliable identifies the student (no username and no name) or its
// username belongs to someone else. Anything else wrong is a warning: the rest of the row is imported,
// bad values are left empty, and the warning is kept with the student (StudentImport).
// A username already on a student of this organization updates that student instead: non-empty cells
// fill in their profile, the password is never touched, and fees are never billed twice.
// With strict, rows that have warnings are held back instead.
async function importStudents({ user, rows, dryRun = false, strict = false, fileName = "" }) {
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "No rows to import");
  if (rows.length > MAX_IMPORT) throw httpError(400, `Import up to ${MAX_IMPORT} rows at a time`);
  const { organizationId } = user;
  const today = await getOrgToday(organizationId);
  const seenUsernames = new Map();
  const seenPhones = new Map();
  const generated = new Set();
  // Everything the rows ask about is looked up once for the whole sheet, not once per row: a sheet of
  // a few hundred students otherwise takes minutes, longer than a request may run.
  const wantedUsernames = [...new Set(rows.map((r) => cell(r.username).toLowerCase()).filter(Boolean))];
  const wantedEmails = [...new Set(rows.map((r) => normalizeEmail(r.email || "")).filter((e) => e && isValidEmail(e)))];
  const wantedUserIds = [...new Set(rows.map((r) => cell(r.userId)).filter(Boolean))];
  const [holders, emailHolders, mine, takenUserIds] = await Promise.all([
    wantedUsernames.length ? findManyAcrossDatabases("User", { username: { $in: wantedUsernames } }, "_id username organizationId role") : [],
    wantedEmails.length ? findManyAcrossDatabases("User", { email: { $in: wantedEmails } }, "_id email", { collation: { locale: "en", strength: 2 } }) : [],
    wantedUsernames.length ? User.find({ organizationId, role: "student", username: { $in: wantedUsernames } }) : [],
    wantedUserIds.length ? User.find({ organizationId, userId: { $in: wantedUserIds } }).select("userId").lean() : [],
  ]);
  const holderOf = new Map(holders.map((h) => [h.username, h]));
  const emailOwners = new Map();
  emailHolders.forEach((h) => emailOwners.set(h.email.toLowerCase(), [...(emailOwners.get(h.email.toLowerCase()) || []), String(h._id)]));
  const mineByUsername = new Map(mine.map((m) => [m.username, m]));
  const userIdsTaken = new Set(takenUserIds.map((u) => u.userId));
  const billedRecords = mine.length ? await FeeInvoice.find({ organizationId, studentId: { $in: mine.map((m) => m._id) }, imported: true, isActive: true }).select("studentId amountMinor paidMinor").lean() : [];
  const billedOf = new Map(billedRecords.map((b) => [String(b.studentId), b]));
  const passwordChecks = new Map();
  const checkPassword = async (raw) => {
    if (!passwordChecks.has(raw)) passwordChecks.set(raw, await validatePassword(raw, organizationId));
    return passwordChecks.get(raw);
  };
  let memberRulesChecked = false;
  const report = {
    total: rows.length, valid: 0, created: 0, updated: 0, unchanged: 0, invoices: 0, incomplete: 0,
    warnings: [], incompleteRows: [], discrepancies: 0, duplicates: [], failed: [],
  };

  for (const [index, row] of rows.entries()) {
    const line = Number(row.row) || index + 2;
    const name = cell(row.name).replace(/\s+/g, " ");
    const rawUsername = cell(row.username);
    const label = name || rawUsername;
    const messages = [];
    const warn = (message) => messages.push(message);
    try {
      if (!rawUsername && !name) throw httpError(400, "No username and no name: nothing identifies this student");
      if (rawUsername && (/\s/.test(rawUsername) || rawUsername.length > 64)) throw httpError(400, `Username "${rawUsername}" can't have spaces or be longer than 64 characters`);
      let username = rawUsername.toLowerCase();
      if (username && seenUsernames.has(username)) { report.duplicates.push({ row: line, name: label, reason: `Same username as row ${seenUsernames.get(username)}` }); continue; }
      if (username) seenUsernames.set(username, line);

      const phone = cell(row.phone).slice(0, 40);
      if (phone && digits(phone).length < 7) warn(`Contact "${phone}" doesn't look like a phone number; kept as written`);
      // No username column: the old sheet shape. The contact is then what tells students apart.
      if (!username && phone) {
        if (seenPhones.has(digits(phone))) { report.duplicates.push({ row: line, name: label, reason: `Same contact as row ${seenPhones.get(digits(phone))}` }); continue; }
        seenPhones.set(digits(phone), line);
        if (await User.exists({ organizationId, role: "student", phone })) { report.duplicates.push({ row: line, name: label, reason: `A student with contact ${phone} already exists` }); continue; }
      }

      let existing = null;
      if (username) {
        const hit = holderOf.get(username);
        if (hit) {
          existing = mineByUsername.get(username) || null;
          if (!existing || String(hit.organizationId) !== String(organizationId)) throw httpError(409, `Username "${rawUsername}" belongs to another account`);
        }
      }

      let email = "";
      if (cell(row.email)) {
        const wanted = normalizeEmail(row.email);
        if (!isValidEmail(wanted)) warn(`Email "${cell(row.email)}" isn't valid, so it was left empty`);
        else if ((emailOwners.get(wanted.toLowerCase()) || []).some((id) => !existing || id !== String(existing._id))) {
          warn(`Email ${wanted} is already used by another account, so it was left empty`);
        } else { email = wanted; emailOwners.set(wanted.toLowerCase(), [`row ${line}`]); }
      }
      const joined = parseDate(row.joiningDate, "Joining date", warn);
      const givenDue = parseDate(row.dueDate, "Due date", warn);
      const plan = feePlan(row, warn);
      const dueDate = dueDateOf(givenDue, joined, today, plan?.status);
      checkDue(plan, dueDate, today, warn);
      const course = cell(row.course).slice(0, 150);
      const fields = {
        phone, studentWhatsapp: cell(row.whatsapp).slice(0, 40), location: cell(row.location), course, joiningDate: joined,
        education: cell(row.education),
      };

      let password;
      if (!existing) {
        const raw = cell(row.password).replace(/^mailto:/i, "");
        if (!raw) warn("No password: use Reset Password on Members to give a sign-in");
        else {
          const errors = await checkPassword(raw);
          if (errors.length) warn(`The password doesn't meet the password rules (${errors.join(", ")}): use Reset Password on Members`);
          else password = raw;
        }
      }
      if (!name && !existing) warn("No name: the username is shown until a name is added");

      if (strict && messages.length) {
        report.failed.push({ row: line, name: label, message: `Held back (warnings): ${messages.join("; ")}` });
        continue;
      }

      const original = Object.fromEntries(Object.entries(row).filter(([k, v]) => !["password", "extra", "row"].includes(k) && cell(v)).map(([k, v]) => [k, cell(v)]));
      const extra = Object.fromEntries(Object.entries(row.extra && typeof row.extra === "object" ? row.extra : {}).filter(([, v]) => cell(v)).slice(0, MAX_EXTRA).map(([k, v]) => [String(k).slice(0, 80), cell(v).slice(0, 500)]));
      const record = { fileName: cell(fileName).slice(0, 200), row: line, original, extra, warnings: messages };

      if (existing) {
        const changes = {};
        for (const [key, value] of Object.entries(fields)) if (value && value !== (existing[key] || "")) changes[key] = value;
        if (email && email !== existing.email) changes.email = email;
        if (name) {
          const split = splitName(name);
          if (split.firstName !== existing.firstName || split.lastName !== existing.lastName) Object.assign(changes, split);
        }
        const changed = !!Object.keys(changes).length;
        const billed = billedOf.get(String(existing._id));
        if (billed && plan && (billed.amountMinor !== plan.total || billed.paidMinor !== plan.received)) {
          warn(`The sheet's fees (${fees.formatMinor(plan.total)} total, ${fees.formatMinor(plan.received)} received) differ from the fee record (${fees.formatMinor(billed.amountMinor)}, ${fees.formatMinor(billed.paidMinor)}); change it in Fees if the sheet is right`);
        }
        if (!dryRun) {
          await fees.inTransaction(async (session) => {
            if (Object.keys(changes).length) await User.updateOne({ _id: existing._id }, { $set: changes }, { session });
            if (changes.firstName) await FeeInvoice.updateMany({ organizationId, studentId: existing._id }, { $set: { studentName: `${changes.firstName} ${changes.lastName}`.replace(/ -$/, "") } }, { session });
            if (!billed && plan) {
              await createInvoice({ organizationId, student: existing, name: name || `${existing.firstName} ${existing.lastName}`.replace(/ -$/, ""), course, plan, joined, dueDate, today, actorId: user._id, session });
              report.invoices += 1;
            }
            await StudentImport.updateOne(
              { organizationId, studentId: existing._id },
              { $set: { ...record, importedBy: user._id }, $inc: { timesImported: 1 } },
              { upsert: true, session },
            );
          });
        }
        if (changed || (!billed && plan)) report.updated += 1;
        else report.unchanged += 1;
        noteMissing(report, line, label, missingDetails({ ...existing.toObject(), ...changes }));
      } else {
        if (!username) username = await usernameFor(name, phone, generated);
        generated.add(username);
        const input = {
          role: "student", username, email: email || `${username}@${PLACEHOLDER_DOMAIN}`,
          ...(name ? splitName(name) : { firstName: rawUsername, lastName: "-" }),
          phone, studentWhatsapp: fields.studentWhatsapp, education: fields.education || NO_EDUCATION, location: fields.location,
          ...(password ? { password } : {}), mustChangePassword: true,
        };
        const userId = cell(row.userId);
        if (userId && userIdsTaken.has(userId)) throw httpError(409, `User ID ${userId} is already used`);
        if (userId) userIdsTaken.add(userId);
        // createMember's own checks run in full on a real import; for the preview, once is enough to catch
        // anything about the organization itself, since everything per row was checked above.
        if (dryRun) {
          if (!memberRulesChecked) await createMember(user.role, organizationId, input, { dryRun, userId });
          memberRulesChecked = true;
        }
        else {
          await fees.inTransaction(async (session) => {
            const { user: student } = await createMember(user.role, organizationId, input, { session, userId });
            if (course || joined) await User.updateOne({ _id: student._id }, { $set: { course, joiningDate: joined } }, { session });
            if (plan) await createInvoice({ organizationId, student, name: name || rawUsername, course, plan, joined, dueDate, today, actorId: user._id, session });
            await StudentImport.create([{ organizationId, studentId: student._id, importedBy: user._id, ...record }], { session });
          });
          report.created += 1;
          if (plan) report.invoices += 1;
        }
        noteMissing(report, line, label, missingDetails({ ...fields, ...input }));
      }
      report.valid += 1;
      if (plan?.notes.length) report.discrepancies += 1;
      if (messages.length) report.warnings.push({ row: line, name: label, messages });
    } catch (err) {
      if (!err.statusCode && !err.status) throw err;
      report.failed.push({ row: line, name: label, message: err.message });
    }
  }
  return report;
}

module.exports = { importStudents, missingDetails, nameMissing, isPlaceholderEmail, MAX_IMPORT, paise, parseDate, PLACEHOLDER_DOMAIN };
