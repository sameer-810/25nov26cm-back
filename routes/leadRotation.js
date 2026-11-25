const express = require("express");
const Organization = require("../models/Organization");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");
const { logActivity } = require("../utils/activityLogger");
const { requireCrm, allowRoles, CRM_ROLES } = require("../utils/academy/access");
const { eligible } = require("../utils/leadRotation");

// Round-robin settings for new leads. The org admin chooses who takes part.
const router = express.Router();
router.use(authMiddleware, requireCrm, allowRoles("org_admin"));

const view = async (organizationId) => {
  const org = await Organization.findById(organizationId).select("leadRotation").populate("leadRotation.members", "firstName lastName role isActive").lean();
  const rotation = org?.leadRotation || { enabled: false, members: [], cursor: 0 };
  const members = rotation.members || [];
  const ready = await eligible(organizationId, members.map((m) => m._id));
  return {
    enabled: !!rotation.enabled,
    members: members.map((m) => ({ ...m, canTakeLeads: ready.some((id) => String(id) === String(m._id)) })),
    next: members.length ? members[(rotation.cursor || 0) % members.length]?._id : null,
  };
};

router.get("/", asyncHandler(async (req, res) => res.json(await view(req.user.organizationId))));

// Body: { enabled, members: [userId, ...] } in the order leads should go round.
router.put("/", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const set = {};
  if (req.body.enabled !== undefined) set["leadRotation.enabled"] = req.body.enabled === true;
  if (req.body.members !== undefined) {
    if (!Array.isArray(req.body.members) || req.body.members.length > 200) throw httpError(400, "members must be a list of up to 200 people");
    const ids = [...new Set(req.body.members.map(String))];
    set["leadRotation.members"] = await assertOrgUsers(ids, organizationId, "members", { roles: CRM_ROLES });
    set["leadRotation.cursor"] = 0;
  }
  if (!Object.keys(set).length) throw httpError(400, "Nothing to change");
  await Organization.updateOne({ _id: organizationId }, { $set: set });
  const result = await view(organizationId);
  await logActivity(req.user._id, organizationId, "lead_rotation_updated", `${result.enabled ? "on" : "off"}, ${result.members.length} people`, req.ip);
  res.json(result);
}));

module.exports = router;
