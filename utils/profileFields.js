// Optional profile details (personal, contact, employment) an admin fills in now or later.
// Used by Edit Member (PUT /api/users/:id) and the employee import's update mode.
const { httpError } = require("./identity");
const { isValidDateString } = require("./dates");

const EMPLOYMENT_TYPES = ["full_time", "part_time", "contract", "intern", "consultant"];
const EMPLOYMENT_WORDS = { "full time": "full_time", fulltime: "full_time", "part time": "part_time", parttime: "part_time", contractor: "contract", internship: "intern" };

const PROFILE_FIELDS = {
  dateOfBirth: { label: "Date of birth", date: true },
  gender: { label: "Gender", max: 30 },
  address: { label: "Address", max: 500 },
  alternatePhone: { label: "Alternate phone", max: 40 },
  emergencyContactName: { label: "Emergency contact name", max: 120 },
  emergencyContactPhone: { label: "Emergency contact phone", max: 40 },
  joiningDate: { label: "Joining date", date: true },
  course: { label: "Course", max: 150 },
  employmentType: { label: "Employment type", choice: true },
};

// Excel sends dates as text, a JS date string, or a serial day number.
function dateValue(value, label) {
  if (typeof value === "number" && value > 59 && value < 80000) return new Date(Date.UTC(1899, 11, 30) + value * 86400000).toISOString().slice(0, 10);
  const text = String(value).trim();
  if (isValidDateString(text)) return text;
  const parsed = /^\d{4}-\d{2}-\d{2}T/.test(text) ? text.slice(0, 10) : "";
  if (isValidDateString(parsed)) return parsed;
  throw httpError(400, `${label} must be a date like 2026-01-31`);
}

// The cleaned value of one field; "" clears it (Edit Member only: the import skips empty cells).
function cleanProfileField(key, raw) {
  const spec = PROFILE_FIELDS[key];
  if (raw === null || raw === undefined || String(raw).trim() === "") return "";
  if (spec.date) return dateValue(raw, spec.label);
  if (spec.choice) {
    const word = String(raw).trim().toLowerCase().replace(/[-_]+/g, " ");
    const value = EMPLOYMENT_WORDS[word] || word.replace(/ /g, "_");
    if (!EMPLOYMENT_TYPES.includes(value)) throw httpError(400, `Employment type must be one of: Full time, Part time, Contract, Intern, Consultant`);
    return value;
  }
  return String(raw).trim().slice(0, spec.max);
}

// Every profile field present in `body`, cleaned. With skipEmpty, empty values are left out.
function profileUpdate(body, { skipEmpty = false } = {}) {
  const out = {};
  for (const key of Object.keys(PROFILE_FIELDS)) {
    if (body[key] === undefined) continue;
    if (skipEmpty && String(body[key] ?? "").trim() === "") continue;
    out[key] = cleanProfileField(key, body[key]);
  }
  return out;
}

module.exports = { PROFILE_FIELDS, EMPLOYMENT_TYPES, profileUpdate, cleanProfileField };
