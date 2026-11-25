const AcademyCounter = require("../models/AcademyCounter");
const Organization = require("../models/Organization");
const User = require("../models/User");
const { httpError } = require("./identity");

const MAX_SEQ = 1e12;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PREFIX = /^[A-Z0-9][A-Z0-9/_-]{0,11}$/;

// The next free member code (User ID) of an organization, e.g. STU-0001. The counter moves with one
// atomic $inc, so members created at the same moment never share a number. A new prefix starts after
// the highest code already in use with it, and a number someone already holds is skipped. Inside a
// transaction (`session`) a failed creation also rolls the counter back, so no number is lost.
async function nextMemberCode(organizationId, { session } = {}) {
  const org = await Organization.findById(organizationId).select("memberCodePrefix memberCodeDigits").session(session || null).lean();
  const prefix = org?.memberCodePrefix ?? "ID-";
  const digits = org?.memberCodeDigits || 4;
  const key = `memberCode:${prefix}`;
  if (!(await AcademyCounter.exists({ organizationId, key }).session(session || null))) {
    const codes = await User.find({ organizationId, userId: new RegExp(`^${escapeRegex(prefix)}\\d+$`) }).select("userId").session(session || null).lean();
    // An old hand-typed code too large to count from exactly (e.g. a phone number) is ignored.
    const highest = codes.reduce((max, u) => {
      const n = Number(u.userId.slice(prefix.length));
      return Number.isSafeInteger(n) && n < MAX_SEQ ? Math.max(max, n) : max;
    }, 0);
    // Outside the caller's transaction: a clash between two first seeds would abort it. $max keeps
    // whichever seed is higher, so seeding twice is harmless.
    await AcademyCounter.updateOne({ organizationId, key }, { $max: { seq: highest } }, { upsert: true })
      .catch((err) => { if (err.code !== 11000) throw err; });
  }
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { seq } = await AcademyCounter.findOneAndUpdate({ organizationId, key }, { $inc: { seq: 1 } }, { new: true, upsert: true, session });
    const code = `${prefix}${String(seq).padStart(digits, "0")}`;
    if (!(await User.exists({ organizationId, userId: code }).session(session || null))) return code;
  }
  throw httpError(503, "Couldn't assign a User ID. Try again, or change the User ID prefix in Settings.");
}

module.exports = { nextMemberCode, PREFIX };
