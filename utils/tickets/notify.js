const User = require("../../models/User");
const TicketGroup = require("../../models/TicketGroup");
const TicketDelivery = require("../../models/TicketDelivery");
const { createNotification } = require("../notifier");
const { isMailEnabled, sendMail } = require("../mailer");
const { userAccess } = require("./access");
const { getConfig } = require("./config");
const { portalLink, threadHeaders } = require("./emails");

async function deliverOne(ticket, user, channel, occurrence, title, message, email, extra) {
  const delivery = await TicketDelivery.create({
    organizationId: ticket.organizationId,
    ticketId: ticket._id,
    userId: user._id,
    channel,
    deliveryKey: `${ticket._id}:${occurrence}:${user._id}:${channel}`,
  }).catch((err) => {
    if (err.code === 11000) return null; // Already delivered for this occurrence.
    throw err;
  });
  if (!delivery) return;
  try {
    if (channel === "email") {
      const link = portalLink(ticket);
      await sendMail({
        to: user.email,
        subject: email?.subject || `[${ticket.ticketKey}] ${title}`,
        text: email?.text || `${message}${link ? `\n\nView the ticket: ${link}` : ""}`,
        headers: threadHeaders(ticket),
      });
    } else if (!(await createNotification(user._id, ticket.organizationId, "ticket", title, message, ticket._id, extra))) throw new Error("Not stored");
    delivery.status = "sent";
  } catch (err) {
    delivery.status = "failed";
    delivery.error = String(err.message).slice(0, 300);
  }
  await delivery.save();
}

// Sends to each recipient once per occurrence. Only ever called with text that is
// safe for that audience, so internal notes never go to requesters by this route.
// options.event: the Ticket Settings email switch that governs this send (created, assigned, status,
//   priority, reply, closed); off means in-app only.
// options.email: { subject, text } to use for the email instead of the title and message.
// options.channels: limit to some channels, e.g. ["email"] for the requester's own new ticket.
// options.alert: { category, meta } for the in-app notification, e.g. the ticket-assigned alert.
async function deliver(ticket, occurrence, title, message, userIds, exceptUserId, options = {}) {
  const ids = [...new Set(userIds.filter(Boolean).map(String))].filter((id) => id !== String(exceptUserId || ""));
  if (!ids.length) return;
  const channels = options.channels || ["in_app", "email"];
  let emailOn = isMailEnabled() && channels.includes("email");
  if (emailOn && options.event) emailOn = (await getConfig(ticket.organizationId)).emailNotifications?.[options.event] !== false;
  const users = await User.find({ _id: { $in: ids }, organizationId: ticket.organizationId, isActive: true }).select("email").lean();
  for (const user of users) {
    if (channels.includes("in_app")) await deliverOne(ticket, user, "in_app", occurrence, title, message, undefined, options.alert);
    if (emailOn && user.email) await deliverOne(ticket, user, "email", occurrence, title, message, options.email);
  }
}

const adminIds = (organizationId) => User.find({ organizationId, role: "org_admin", isActive: true }).distinct("_id");

async function groupLead(ticket) {
  if (!ticket.groupId) return null;
  const group = await TicketGroup.findById(ticket.groupId).select("leadId").lean();
  return group?.leadId || null;
}

// The people working a ticket: its agent, else its group, else the admins.
async function workers(ticket) {
  if (ticket.agentId) return [ticket.agentId];
  if (ticket.groupId) {
    const group = await TicketGroup.findById(ticket.groupId).select("leadId memberIds").lean();
    const ids = [...(group?.memberIds || []), group?.leadId].filter(Boolean);
    if (ids.length) return ids;
  }
  return adminIds(ticket.organizationId);
}

// Watchers who can still see the ticket. Access can end after someone starts watching.
async function watcherIds(ticket) {
  const allowed = await Promise.all((ticket.watchers || []).map(async (id) => ((await userAccess(ticket, id)).see ? id : null)));
  return allowed.filter(Boolean);
}

module.exports = { deliver, workers, adminIds, groupLead, watcherIds };
