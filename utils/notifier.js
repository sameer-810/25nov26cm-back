const Notification = require("../models/Notification");

async function createNotification(userId, organizationId, type, title, message, relatedId) {
  try {
    return await Notification.create({
      userId,
      organizationId: organizationId || undefined,
      type,
      title,
      message: message || "",
      relatedId: relatedId || undefined,
    });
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
    return await Notification.insertMany(docs);
  } catch (e) {
    console.error("Notification error:", e.message);
    return [];
  }
}

module.exports = { createNotification, notifyMultiple };
