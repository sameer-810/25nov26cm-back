const express = require("express");
const Notification = require("../models/Notification");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId } = require("../utils/identity");

const router = express.Router();
router.use(authMiddleware);

const clampInt = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

// The bell shows the last five hours only; older notifications stay stored until they expire.
// "Time Entry Logged" is no longer sent, and the ones saved before that are hidden.
const WINDOW_MS = 5 * 60 * 60 * 1000;
const visible = (userId) => {
  const now = Date.now();
  return { userId, title: { $ne: "Time Entry Logged" }, createdAt: { $gte: new Date(now - WINDOW_MS), $lte: new Date(now) } };
};

router.get("/", asyncHandler(async (req, res) => {
  const page = clampInt(req.query.page, 1, 1, 10000);
  const limit = clampInt(req.query.limit, 20, 1, 100);
  const filter = visible(req.user._id);

  const [total, unreadCount, notifications] = await Promise.all([
    Notification.countDocuments(filter),
    Notification.countDocuments({ ...filter, isRead: false }),
    Notification.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
  ]);
  return res.json({ notifications, total, unreadCount, page });
}));

router.get("/unread-count", asyncHandler(async (req, res) => {
  const count = await Notification.countDocuments({ ...visible(req.user._id), isRead: false });
  return res.json({ count });
}));

router.put("/read-all", asyncHandler(async (req, res) => {
  await Notification.updateMany({ userId: req.user._id, isRead: false }, { isRead: true });
  return res.json({ message: "All notifications marked as read" });
}));

router.put("/:id/read", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Notification not found" });
  const notif = await Notification.findOneAndUpdate(
    { _id: req.params.id, userId: req.user._id },
    { isRead: true },
    { new: true }
  );
  if (!notif) return res.status(404).json({ message: "Notification not found" });
  return res.json(notif);
}));

module.exports = router;
