// Push to the mobile app through Expo's push service, so alerts arrive while the app is in the
// background or closed. In the foreground the app's web page plays the sound itself.
//
// Each category has its own Android channel and sound (set up in expo-app/src/notifications.ts); the
// channel decides the sound on Android 8+, `sound` decides it on iOS. Only the title, the short
// message and ids for opening the right page are sent: nothing else leaves the server.
// Optional EXPO_ACCESS_TOKEN (server environment) if push security is turned on in the Expo account.
const User = require("../models/User");

const ENDPOINT = "https://exp.host/--/api/v2/push/send";
const CHANNELS = {
  normal: { channelId: "normal", sound: "notify.wav", priority: "default" },
  reminder: { channelId: "reminder", sound: "reminder.wav", priority: "high" },
  ticket_assigned: { channelId: "ticket", sound: "ticket.wav", priority: "high" },
};

const urlFor = (n) => (n.category === "ticket_assigned" && n.relatedId ? `/tickets/${n.relatedId}` : n.meta?.url || "/");

function messagesFor(tokens, n) {
  const channel = CHANNELS[n.category] || CHANNELS.normal;
  return tokens.map((to) => ({
    to,
    title: n.title,
    body: String(n.message || "").slice(0, 180),
    sound: channel.sound,
    channelId: channel.channelId,
    priority: channel.priority,
    categoryId: n.category === "ticket_assigned" ? "ticket" : undefined,
    data: { notificationId: String(n._id), category: n.category, url: urlFor(n) },
  }));
}

async function post(messages) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  const res = await fetch(ENDPOINT, { method: "POST", headers, body: JSON.stringify(messages) });
  const body = await res.json().catch(() => ({}));
  return Array.isArray(body.data) ? body.data : [];
}

// Never throws and never delays the request that created the notification.
function sendPush(userIds, notification) {
  if (process.env.PUSH_DISABLED === "true" || !userIds?.length) return;
  (async () => {
    const users = await User.find({ _id: { $in: userIds }, "pushTokens.0": { $exists: true } }).select("+pushTokens").lean();
    const tokens = users.flatMap((u) => u.pushTokens.map((t) => t.token));
    // Expo accepts up to 100 messages per request.
    for (let i = 0; i < tokens.length; i += 100) {
      const batch = tokens.slice(i, i + 100);
      const tickets = await post(messagesFor(batch, notification));
      // A phone that uninstalled the app: forget its token.
      const dead = batch.filter((_, j) => tickets[j]?.details?.error === "DeviceNotRegistered");
      if (dead.length) await User.updateMany({ _id: { $in: userIds } }, { $pull: { pushTokens: { token: { $in: dead } } } });
    }
  })().catch((err) => console.error("Push error:", err.message));
}

module.exports = { sendPush, messagesFor, CHANNELS };
