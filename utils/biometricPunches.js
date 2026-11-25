// Turns stored fingerprint punches into attendance through the same check-in
const { eachDatabase } = require("./tenancy");
// and check-out rules the app uses. A punch toggles: IN when the member has no
// open session that day, OUT when they do.
const Attendance = require("../models/Attendance");
const BiometricDevice = require("../models/BiometricDevice");
const BiometricPunch = require("../models/BiometricPunch");
const User = require("../models/User");
const { loadMarkContext, nowInPolicyZone, checkIn, checkOut } = require("./attendanceActions");
const { zonedToInstant } = require("./dates");

// A punch this soon after the last check-in or check-out, by any method, is the
// same person touching the machine twice (or right after using the app).
const REPEAT_MINUTES = process.env.BIOMETRIC_REPEAT_MINUTES ? Number(process.env.BIOMETRIC_REPEAT_MINUTES) : 2;
// Beyond this, a punch dated in the future means the machine's clock is wrong.
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

const ruleRefusal = (err) => err.statusCode && err.statusCode < 500;

// What one punch does. Throws only on a storage failure, leaving it pending.
async function applyPunch(punch) {
  const device = await BiometricDevice.findOne({ serial: punch.serial, isActive: true }).lean();
  if (!device) return { result: "unknown_device", reason: "This machine is not registered to an organization, or is deactivated" };

  const organizationId = device.organizationId;
  const user = await User.findOne({ organizationId, biometricId: punch.biometricId, isActive: true });
  if (!user) return { organizationId, result: "unknown_user", reason: `No active member has biometric ID ${punch.biometricId}` };

  const base = { organizationId, userId: user._id };
  let ctx;
  try {
    ctx = await loadMarkContext(organizationId);
  } catch (err) {
    if (ruleRefusal(err)) return { ...base, result: "rejected", reason: err.message };
    throw err;
  }
  const { policies, org } = ctx;

  const [date, time] = punch.deviceTime.split(" ");
  const at = zonedToInstant(date, time, policies[0]?.timezone);
  base.punchedAt = at;
  if (at.getTime() - Date.now() > FUTURE_TOLERANCE_MS) {
    return { ...base, result: "rejected", reason: "The punch is dated in the future; check the machine's date and time" };
  }

  const { dateStr: day } = nowInPolicyZone(policies[0], at);
  const records = await Attendance.find({ userId: user._id, date: day });
  const events = records.flatMap((r) => r.sessions.flatMap((s) => [s.checkIn, s.checkOut])).filter(Boolean);
  // To the second: the machine's clock has no milliseconds, an app check-in does.
  const last = events.length ? Math.floor(Math.max(...events.map(Number)) / 1000) * 1000 : null;
  if (last !== null && at.getTime() < last) {
    // ponytail: an out-of-order punch (machine catching up after the app was used) is refused, not re-sorted into the day.
    return { ...base, result: "rejected", reason: "Earlier than the last check-in or check-out already recorded that day" };
  }
  if (last !== null && at.getTime() - last < REPEAT_MINUTES * 60 * 1000) {
    return { ...base, result: "duplicate", reason: `Within ${REPEAT_MINUTES} minutes of the last check-in or check-out` };
  }

  // A backlog punch from an earlier day updates attendance without notifying anyone.
  const notify = day === nowInPolicyZone(policies[0]).dateStr;
  const open = records.find((r) => {
    const lastSession = r.sessions[r.sessions.length - 1];
    return lastSession && !lastSession.checkOut;
  });
  try {
    if (open) {
      const record = await checkOut({ user, policies, policyId: open.policyId, at, source: "biometric", notify });
      return { ...base, result: "check_out", attendanceId: record._id };
    }
    const { record } = await checkIn({ user, policies, org, at, source: "biometric", notify });
    return { ...base, result: "check_in", attendanceId: record._id };
  } catch (err) {
    if (ruleRefusal(err)) return { ...base, result: "rejected", reason: err.message };
    throw err;
  }
}

async function drain() {
  for (;;) {
    const batch = await BiometricPunch.find({ result: "pending" }).sort({ deviceTime: 1, _id: 1 }).limit(100);
    if (!batch.length) return;
    for (const punch of batch) {
      const outcome = await applyPunch(punch);
      await BiometricPunch.updateOne({ _id: punch._id }, { $set: { reason: "", ...outcome, processedAt: new Date() } });
    }
  }
}

// ponytail: one worker per process, so one member's punches never race each
// other. Run a single API instance; several would each drain the same queue.
let chain = Promise.resolve();
function processPendingPunches() {
  chain = chain.then(() => eachDatabase(drain, "biometric punches"));
  return chain;
}

// Stores a punch once; a re-sent copy is a no-op. True when it was new.
async function storePunch(serial, { biometricId, deviceTime, raw }) {
  try {
    const res = await BiometricPunch.updateOne(
      { serial, biometricId, deviceTime },
      { $setOnInsert: { serial, biometricId, deviceTime, raw, receivedAt: new Date(), result: "pending" } },
      { upsert: true }
    );
    return res.upsertedCount > 0;
  } catch (err) {
    if (err.code === 11000) return false; // the same punch stored by an overlapping request
    throw err;
  }
}

// Punches kept back for a reason that has now gone away are applied again.
async function requeue(filter) {
  const res = await BiometricPunch.updateMany(filter, { $set: { result: "pending", reason: "" } });
  if (res.modifiedCount) processPendingPunches();
}
const requeueDevice = (serial) => requeue({ serial, result: "unknown_device" });
const requeueBiometricId = (organizationId, biometricId) => requeue({ organizationId, biometricId, result: "unknown_user" });

module.exports = { processPendingPunches, storePunch, requeueDevice, requeueBiometricId };
