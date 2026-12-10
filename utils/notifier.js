const Notification = require("../models/Notification");
const { sendPush } = require("./push");

// extra: { category: "normal" | "reminder" | "ticket_assigned", meta } - which sound and popup the apps use.
async function createNotification(userId, organizationId, type, title, message, relatedId, extra = {}) {
  try {
    const doc = await Notification.create({
      userId,
      organizationId: organizationId || undefined,
      type,
      title,
      message: message || "",
      relatedId: relatedId || undefined,
      category: extra.category || "normal",
      meta: extra.meta,
    });
    sendPush([userId], doc);
    return doc;
  } catch (e) {
    console.error("Notification error:", e.message);
    return null;
  }
}

async function notifyMultiple(userIds, organizationId, type, title, message, relatedId) {
  try {
    const docs = userIds.map((uid) => ({
      userId: uid,
      organizationId: organizationId || undefined,
      type,
      title,
      message: message || "",
      relatedId: relatedId || undefined,
    }));
    const saved = await Notification.insertMany(docs);
    if (saved[0]) sendPush(userIds, saved[0]);
    return saved;
  } catch (e) {
    console.error("Notification error:", e.message);
    return [];
  }
}

module.exports = { createNotification, notifyMultiple };
