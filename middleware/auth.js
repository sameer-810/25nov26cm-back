const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { memberMayUse } = require("../utils/toolAccess");
const { disabledFeature, LABELS: FEATURE_LABELS } = require("../utils/features");
const { missingPermission } = require("../utils/permissions");
const { touchSession, sessionEnded } = require("../utils/sessions");
const { contextFor, runInContext, runForOrganization } = require("../utils/tenancy");
const { isObjectId } = require("../utils/identity");
const { applyActiveRole } = require("../utils/roleAccess");

const authMiddleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ message: "No token provided" });
    }

    const token = authHeader.split(" ")[1];
    // expiry is enforced from the token's own `exp` claim (set at sign time);
    // passing expiresIn here is a no-op that misleadingly implies verification.
    // Pin the algorithm: tokens are only ever signed with HS256.
    const decoded = jwt.verify(token, process.env.SESSION_SECRET, { algorithms: ["HS256"] });
    // The organization in the token picks the database; everything after this runs against it.
    let context;
    try {
      context = await contextFor(decoded.oid);
    } catch (err) {
      console.error("[auth] organization database unavailable:", err.message);
      return res.status(503).json({ message: "Your organization's database is not reachable right now. Try again shortly." });
    }
    return runInContext(context, () => signedIn(req, res, next, decoded));
  } catch (error) {
    return res.status(401).json({ message: "Invalid token" });
  }
};

async function signedIn(req, res, next, decoded) {
  try {
    const user = await User.findById(decoded.userId).select("-password");

    // A token names its organization; a record of another one (or a stale copy left in the shared
    // database after a move, which the shared context never returns) is not this person.
    if (!user || (decoded.oid && String(user.organizationId) !== String(decoded.oid))) {
      return res.status(401).json({ message: "User not found" });
    }

    if ((decoded.tv || 0) !== (user.tokenVersion || 0)) {
      return res.status(401).json({ message: "Session expired. Please sign in again." });
    }

    if (await sessionEnded(decoded.sid)) {
      return res.status(401).json({ message: "You signed out. Please sign in again." });
    }

    if (!user.isActive) {
      return res.status(403).json({ message: "Account is deactivated" });
    }

    // A person with more than one role acts in the one named in their token (utils/roleAccess.js).
    await applyActiveRole(user, decoded.ar);

    // One check for every route, so a new route can't forget it.
    if (user.role === "member" && !memberMayUse(user, req.originalUrl)) {
      return res.status(403).json({ message: "Your account can only use the features your admin selected" });
    }

    const off = await disabledFeature(user.organizationId, req.originalUrl);
    if (off) return res.status(403).json({ message: `${FEATURE_LABELS[off]} is turned off for your organization`, feature: off });

    const missing = missingPermission(user, req.originalUrl);
    if (missing) return res.status(403).json({ message: `Ask your admin for access to ${missing.label}`, permission: missing.key });

    req.user = user;
    req.sessionId = decoded.sid || null;
    touchSession(decoded.sid);
    // The superadmin works on one organization at a time, named in the request; that runs in the
    // organization's own database when it has one. (Organization routes taking :id do the same.)
    const target = user.role === "superadmin" ? String(req.query?.organizationId || req.body?.organizationId || "") : "";
    if (isObjectId(target)) return runForOrganization(target, next);
    next();
  } catch (error) {
    return res.status(401).json({ message: "Invalid token" });
  }
};

const roleMiddleware = (...roles) => {
  return [authMiddleware, (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    next();
  }];
};

// The opposite of roleMiddleware: everyone signed in except the listed roles.
const denyRoles = (...roles) => [authMiddleware, (req, res, next) => (
  roles.includes(req.user.role) ? res.status(403).json({ message: "Insufficient permissions" }) : next()
)];

module.exports = { authMiddleware, roleMiddleware, denyRoles };
