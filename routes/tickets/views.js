const express = require("express");
const TicketView = require("../../models/TicketView");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isObjectId } = require("../../utils/identity");
const { cleanFilters } = require("./filters");

// A user's saved list views. Every query names both the user and the organization.
const router = express.Router();
const MAX_VIEWS = 50;

router.get("/", asyncHandler(async (req, res) => {
  if (!req.user.organizationId) return res.json([]);
  res.json(await TicketView.find({ organizationId: req.user.organizationId, userId: req.user._id }).sort({ name: 1 }).lean());
}));

// Saving under an existing name replaces that view.
router.post("/", asyncHandler(async (req, res) => {
  const { organizationId, _id: userId } = req.user;
  if (!organizationId) throw httpError(400, "Views belong to an organization");
  const name = String(req.body?.name ?? "").trim();
  if (!name || name.length > 60) throw httpError(400, "Give the view a name of up to 60 characters");
  const owner = { organizationId, userId };
  const exists = await TicketView.exists({ ...owner, name });
  if (!exists && (await TicketView.countDocuments(owner)) >= MAX_VIEWS) throw httpError(400, `You can save up to ${MAX_VIEWS} views`);
  try {
    const view = await TicketView.findOneAndUpdate({ ...owner, name }, { filters: cleanFilters(req.body?.filters) }, { upsert: true, new: true });
    res.status(201).json(view);
  } catch (err) {
    if (err.code === 11000) throw httpError(409, "A view with this name was just saved");
    throw err;
  }
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "View not found");
  const { deletedCount } = await TicketView.deleteOne({ _id: req.params.id, organizationId: req.user.organizationId, userId: req.user._id });
  if (!deletedCount) throw httpError(404, "View not found");
  res.json({ message: "View deleted" });
}));

module.exports = router;
