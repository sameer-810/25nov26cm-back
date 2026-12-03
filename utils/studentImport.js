const crypto = require("crypto");
const User = require("../models/User");
const FeeInvoice = require("../models/FeeInvoice");
const FeePayment = require("../models/FeePayment");
const { createMember } = require("./members");
const { findAcrossDatabases } = require("./tenancy");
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

const cell = (value) => String(value ?? "").trim();
const digits = (value) => cell(value).replace(/\D/g, "");

// "₹ 25,000", "Rs.25000.50", "25000" → paise. Empty is 0.
function paise(value, label) {
  const raw = cell(value).replace(/rs\.?|inr|₹|,|\s/gi, "");
  if (!raw) return 0;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0) throw httpError(400, `${label} "${cell(value)}" is not an amount`);
  return Math.round(amount * 100);
}

// The sheet's Payment Status, as the invoice will work it out. Blank is not checked.
const STATUS_WORDS = { paid: "paid", "fully paid": "paid", partial: "partial", "partially paid": "partial", unpaid: "unpaid", pending: "unpaid", due: "unpaid", "not paid": "unpaid", overdue: "overdue" };

function paymentStatus(value) {
  const raw = cell(value);
  if (!raw) return "";
  const status = STATUS_WORDS[raw.toLowerCase().replace(/s+/g, " ")];
  if (!status) throw httpError(400, `Payment status "${raw}" must be Paid, Partial, Unpaid or Overdue`);
  return status;
}

// Checks the status against the amounts and due date, so the invoice shows the status the sheet says.
function assertStatusMatches(status, { total, received, dueDate, today }) {
  if (!status) return;
  const balance = total - received;
  const problem = !total ? "there are no Total fees"
    : status === "paid" && balance ? `the balance is ${fees.formatMinor(balance)}`
      : status === "partial" && (!received || !balance) ? (received ? "nothing is left to pay" : "nothing was received")
        : status === "unpaid" && received ? `${fees.formatMinor(received)} was received`
          : status === "overdue" && !balance ? "nothing is left to pay"
            : status === "overdue" && dueDate >= today ? `the balance is due on ${dueDate}, not before today (add a Due date column)`
              : (status === "partial" || status === "unpaid") && dueDate < today ? `the balance was due on ${dueDate}, so it is Overdue (add a later Due date or mark it Overdue)`
                : "";
  if (problem) throw httpError(400, `Payment status says ${status[0].toUpperCase()}${status.slice(1)} but ${problem}`);
}

// YYYY-MM-DD, or day first as Indian sheets write it: 5/1/2026, 05-01-2026, 05.01.26.
function isoDate(value, label = "Joining date") {
  const raw = cell(value);
  if (!raw) return "";
  if (isValidDateString(raw)) return raw;
  const m = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  const date = m && `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  if (!date || !isValidDateString(date)) throw httpError(400, `${label} "${raw}" must be a date like 2026-01-05 or 05/01/2026`);
  return date;
}

function splitName(name) {
  const [firstName, ...rest] = name.split(/\s+/);
  return { firstName, lastName: rest.join(" ") || "-" };
}

// name.surname plus the phone's last four digits, with a random ending if that is taken.
async function usernameFor(name, phone, taken) {
  const base = `${name.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "").slice(0, 30) || "student"}${digits(phone).slice(-4)}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = attempt ? `${base}${crypto.randomInt(100, 1000)}` : base;
    if (!taken.has(candidate) && !(await findAcrossDatabases("User", { username: candidate }, "_id")).length) return candidate;
  }
  throw httpError(409, "Couldn't find a free username, add one by hand");
}

// Rows arrive mapped by the browser: { userId, name, phone, email, education, location, course, totalFees,
// received, balance, joiningDate, dueDate, paymentStatus }. Each becomes a student through createMember,
// plus a fee invoice for the total with what was received recorded as one payment, all in one
// transaction. Payment status isn't stored: it is checked against the amounts, and the invoice works it out
// from them, so it follows every later payment.
async function importStudents({ user, rows, dryRun = false }) {
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "No rows to import");
  if (rows.length > MAX_IMPORT) throw httpError(400, `Import up to ${MAX_IMPORT} rows at a time`);
  const { organizationId } = user;
  const today = await getOrgToday(organizationId);
  const seenPhones = new Map();
  const seenIds = new Map();
  const usernames = new Set();
  const report = { total: rows.length, valid: 0, created: 0, invoices: 0, duplicates: [], failed: [] };

  for (const [index, row] of rows.entries()) {
    const line = index + 2; // spreadsheet row number, after the header row
    const name = cell(row.name).replace(/\s+/g, " ");
    try {
      const phone = cell(row.phone);
      if (!name || !phone) throw httpError(400, `Missing ${[!name && "Name", !phone && "Contact"].filter(Boolean).join(", ")}`);
      if (digits(phone).length < 7) throw httpError(400, `Contact "${phone}" is not a phone number`);
      const email = cell(row.email) ? normalizeEmail(row.email) : "";
      if (email && !isValidEmail(email)) throw httpError(400, `Email "${cell(row.email)}" is not valid`);

      const total = paise(row.totalFees, "Total fees");
      const received = paise(row.received, "Total received");
      if (received > total) throw httpError(400, "Total received is more than total fees");
      if (cell(row.balance) && paise(row.balance, "Balance") !== total - received) {
        throw httpError(400, `Balance ${cell(row.balance)} isn't total fees minus total received (${fees.formatMinor(total - received)})`);
      }
      const joined = isoDate(row.joiningDate) || today;
      const status = paymentStatus(row.paymentStatus);
      // The balance falls due on the Due date column, or else on the joining date. A Partial or Unpaid row
      // without a Due date that joined earlier is due today, so it isn't shown as Overdue on import.
      const dueDate = isoDate(row.dueDate, "Due date") || ((status === "partial" || status === "unpaid") && joined < today ? today : joined);
      assertStatusMatches(status, { total, received, dueDate, today });

      const userId = cell(row.userId);
      if (userId && seenIds.has(userId)) { report.duplicates.push({ row: line, name, reason: `Same User ID as row ${seenIds.get(userId)}` }); continue; }
      const key = digits(phone);
      if (seenPhones.has(key)) { report.duplicates.push({ row: line, name, reason: `Same contact as row ${seenPhones.get(key)}` }); continue; }
      seenPhones.set(key, line);
      if (userId) seenIds.set(userId, line);
      if (await User.exists({ organizationId, role: "student", phone })) { report.duplicates.push({ row: line, name, reason: `A student with contact ${phone} already exists` }); continue; }

      const username = await usernameFor(name, phone, usernames);
      usernames.add(username);
      const input = {
        role: "student", username, email: email || `${username}@${PLACEHOLDER_DOMAIN}`, ...splitName(name),
        phone, studentWhatsapp: phone, education: cell(row.education) || NO_EDUCATION, location: row.location,
      };
      if (dryRun) {
        await createMember(user.role, organizationId, input, { dryRun, userId });
        report.valid += 1;
        continue;
      }

      await fees.inTransaction(async (session) => {
        const { user: student } = await createMember(user.role, organizationId, input, { session, userId });
        if (!total) return;
        const course = cell(row.course);
        const [invoice] = await FeeInvoice.create([{
          organizationId, studentId: student._id, studentName: name, createdBy: user._id,
          invoiceKey: fees.formatInvoiceKey(await reserveNumbers(organizationId, "invoice")),
          title: (course ? `${course} fees` : "Course fees").slice(0, 150), amountMinor: total, dueDate,
          paidMinor: received, receiptCount: received ? 1 : 0, notes: "Imported from Excel",
        }], { session });
        if (received) {
          await FeePayment.create([{
            organizationId, invoiceId: invoice._id, studentId: student._id, receiptKey: `${invoice.invoiceKey}-R1`,
            amountMinor: received, date: joined > today ? today : joined, method: "other",
            reference: "Excel import", notes: "Fees received before the import", recordedBy: user._id,
          }], { session });
        }
        report.invoices += 1;
      });
      report.valid += 1;
      report.created += 1;
    } catch (err) {
      if (!err.statusCode && !err.status) throw err;
      report.failed.push({ row: line, name, message: err.message });
    }
  }
  return report;
}

module.exports = { importStudents, MAX_IMPORT, paise, isoDate };
