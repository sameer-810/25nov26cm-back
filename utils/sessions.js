const UserSession = require("../models/UserSession");
const { isObjectId } = require("./identity");

const SEEN_EVERY_MS = 5 * 60 * 1000;
// sid -> last time lastSeenAt was written. One process only: with several servers each
// writes at most once per interval, which is still cheap.
const lastWrite = new Map();

async function startSession(user, req) {
  const now = new Date();
  const session = await UserSession.create({
    userId: user._id, organizationId: user.organizationId || null, loginAt: now, lastSeenAt: now,
    ip: req.ip || "", userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
  });
  return String(session._id);
}

// Called on every authenticated request; writes at most once per five minutes per session.
function touchSession(sid) {
  if (!sid || !isObjectId(String(sid))) return;
  const now = Date.now();
  if (now - (lastWrite.get(sid) || 0) < SEEN_EVERY_MS) return;
  lastWrite.set(sid, now);
  if (lastWrite.size > 50000) lastWrite.clear();
  UserSession.updateOne({ _id: sid, logoutAt: null }, { $set: { lastSeenAt: new Date(now) } }).catch(() => {});
}

async function endSession(sid, userId) {
  if (!sid || !isObjectId(String(sid))) return;
  const now = new Date();
  await UserSession.updateOne({ _id: sid, userId, logoutAt: null }, { $set: { logoutAt: now, lastSeenAt: now } });
  lastWrite.delete(sid);
}

// A signed-out session's token is refused, so a copied token stops working at sign-out
// instead of 30 days later. Tokens without a session id (older ones) are not affected.
async function sessionEnded(sid) {
  if (!sid || !isObjectId(String(sid))) return false;
  return !!(await UserSession.exists({ _id: sid, logoutAt: { $ne: null } }));
}

module.exports = { startSession, touchSession, endSession, sessionEnded };
