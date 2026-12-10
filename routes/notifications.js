const express = require("express");
const Notification = require("../models/Notification");
const User = require("../models/User");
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

// Stops a ticket alert on every device: the person saw it. Only their own notifications.
router.put("/:id/ack", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Notification not found" });
  const notif = await Notification.findOneAndUpdate(
    { _id: req.params.id, userId: req.user._id },
    { $set: { isRead: true }, $min: { acknowledgedAt: new Date() } },
    { new: true }
  );
  if (!notif) return res.status(404).json({ message: "Notification not found" });
  return res.json(notif);
}));

// The mobile app registers its Expo push token for the signed-in person. A token moves to whoever
// signs in on that phone last, so a shared phone never gets someone else's alerts.
const TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/;
router.post("/push-token", asyncHandler(async (req, res) => {
  const token = String(req.body.token || "");
  if (!TOKEN.test(token)) return res.status(400).json({ message: "Invalid push token" });
  const platform = ["android", "ios"].includes(req.body.platform) ? req.body.platform : "";
  await User.updateMany({ _id: { $ne: req.user._id }, "pushTokens.token": token }, { $pull: { pushTokens: { token } } });
  await User.updateOne({ _id: req.user._id }, { $pull: { pushTokens: { token } } });
  await User.updateOne({ _id: req.user._id }, { $push: { pushTokens: { $each: [{ token, platform, updatedAt: new Date() }], $slice: -5 } } });
  return res.json({ message: "Registered" });
}));

router.delete("/push-token", asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.user._id }, { $pull: { pushTokens: { token: String(req.body?.token || req.query.token || "") } } });
  return res.json({ message: "Removed" });
}));

module.exports = router;
