const { httpError } = require("../identity");

// Assistant settings and knowledge: each organization's admin for their own, the superadmin for the platform's.
const requireAdmin = (req, _res, next) => next(["org_admin", "superadmin"].includes(req.user.role) ? undefined : httpError(403, "Access denied"));

module.exports = { requireAdmin };
