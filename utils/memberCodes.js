const AcademyCounter = require("../models/AcademyCounter");
const Organization = require("../models/Organization");
const User = require("../models/User");
const { httpError } = require("./identity");

const MAX_SEQ = 1e12;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PREFIX = /^[A-Z0-9][A-Z0-9/_-]{0,11}$/;
// A counter belongs to the rendered ID namespace, not the person's role. This
// keeps independently configured formats independent, while preventing a
// student and a member using the same legacy format from receiving the same ID.
const keyOf = (_kind, prefix, letters) => `userCode:${prefix}:${letters}`;

// Organizations live in the shared database, so this read never joins the caller's transaction: for an
// organization with its own database that session belongs to another client and MongoDB refuses it.
async function codeFormat(organizationId, kind = "member") {
  const org = await Organization.findById(organizationId).select("memberCodePrefix memberCodeDigits memberCodeLetters studentCodePrefix studentCodeDigits studentCodeLetters").lean();
  const student = kind === "student";
  // Missing student settings deliberately fall back to the legacy shared format.
  return {
    prefix: student ? (org?.studentCodePrefix || org?.memberCodePrefix || "ID-") : (org?.memberCodePrefix || "ID-"),
    digits: student ? (org?.studentCodeDigits || org?.memberCodeDigits || 4) : (org?.memberCodeDigits || 4),
    letters: student ? (org?.studentCodeLetters ?? org?.memberCodeLetters ?? 0) : (org?.memberCodeLetters ?? 0),
  };
}

// A prefix's counter starts after the highest code already in use with it. Runs outside the caller's
// transaction: a clash between two first seeds would abort it. $max keeps whichever seed is higher,
// so seeding twice is harmless. Returns the counter's current value.
async function seededCounter(organizationId, { kind, prefix, letters }, session) {
  const key = keyOf(kind, prefix, letters);
  const existing = await AcademyCounter.findOne({ organizationId, key }).select("seq").session(session || null).lean();
  if (existing) return existing.seq;
  const lettersPattern = letters ? `[A-Z]{${letters}}` : "";
  const codes = await User.find({ organizationId, userId: new RegExp(`^${escapeRegex(prefix)}${lettersPattern}\\d+$`) }).select("userId").session(session || null).lean();
  // An old hand-typed code too large to count from exactly (e.g. a phone number) is ignored.
  const highest = codes.reduce((max, u) => {
    const n = Number(u.userId.slice(prefix.length + letters));
    return Number.isSafeInteger(n) && n < MAX_SEQ ? Math.max(max, n) : max;
  }, 0);
  await AcademyCounter.updateOne({ organizationId, key }, { $max: { seq: highest } }, { upsert: true })
    .catch((err) => { if (err.code !== 11000) throw err; });
  return highest;
}

// The next free member code (User ID) of an organization, e.g. STU-0001. The counter moves with one
// atomic $inc, so members created at the same moment never share a number, and a number someone
// already holds is skipped. Inside a transaction (`session`) a failed creation also rolls the counter
// back, so no number is lost.
function lettersFor(seq, count) {
  if (!count) return "";
  let value = seq - 1;
  let out = "";
  for (let i = 0; i < count; i += 1) { out = String.fromCharCode(65 + (value % 26)) + out; value = Math.floor(value / 26); }
  return out;
}

async function nextMemberCode(organizationId, { session, kind = "member" } = {}) {
  const format = await codeFormat(organizationId, kind);
  const { prefix, digits, letters } = format;
  await seededCounter(organizationId, { kind, prefix, letters }, session);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { seq } = await AcademyCounter.findOneAndUpdate({ organizationId, key: keyOf(kind, prefix, letters) }, { $inc: { seq: 1 } }, { new: true, upsert: true, session });
    const code = `${prefix}${lettersFor(seq, letters)}${String(seq).padStart(digits, "0")}`;
    if (!(await User.exists({ organizationId, userId: code }).session(session || null))) return code;
  }
  throw httpError(503, "Couldn't assign a User ID. Try again, or change the User ID prefix in Settings.");
}

// The number the next new member gets with the current prefix (before skipping any already taken).
async function nextMemberNumber(organizationId, kind = "member") {
  const { prefix, letters } = await codeFormat(organizationId, kind);
  return (await seededCounter(organizationId, { kind, prefix, letters })) + 1;
}

// "Start from" in Settings: the next member with this prefix gets `number`, or the first free one after it.
async function setNextMemberNumber(organizationId, prefix, number, { kind = "member", letters = 0 } = {}) {
  if (!Number.isSafeInteger(number) || number < 1 || number >= MAX_SEQ) throw httpError(400, "Start from must be a whole number from 1");
  await AcademyCounter.updateOne({ organizationId, key: keyOf(kind, prefix, letters) }, { $set: { seq: number - 1 } }, { upsert: true });
}

module.exports = { nextMemberCode, nextMemberNumber, setNextMemberNumber, PREFIX };
