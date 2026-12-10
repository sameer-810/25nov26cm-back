// The signed-in person's own reminders. They are created on a lead (routes/enquiries.js) or a fee
// invoice (routes/fees.js), where access to that record is checked.
const express = require("express");
const Reminder = require("../models/Reminder");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { view } = require("../utils/reminders");

const router = express.Router();
router.use(authMiddleware);

router.get("/", asyncHandler(async (req, res) => {
  const filter = { organizationId: req.user.organizationId, userId: req.user._id };
  const { state, refId } = req.query;
  if (isObjectId(String(refId || ""))) filter.refId = String(refId);
  if (state === "overdue") Object.assign(filter, { status: "pending", dueAt: { $lte: new Date() } });
  else if (state === "pending") Object.assign(filter, { status: "pending", dueAt: { $gt: new Date() } });
  else if (["completed", "dismissed"].includes(state)) filter.status = state;
  const list = await Reminder.find(filter).sort({ dueAt: 1 }).limit(200).lean();
  res.json(list.map(view));
}));

router.patch("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Reminder not found");
  const status = req.body.status;
  if (!["pending", "completed", "dismissed"].includes(status)) throw httpError(400, "status must be pending, completed or dismissed");
  const reminder = await Reminder.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId, userId: req.user._id },
    { $set: { status } },
    { new: true },
  ).lean();
  if (!reminder) throw httpError(404, "Reminder not found");
  res.json(view(reminder));
}));

module.exports = router;
