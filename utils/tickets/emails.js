const User = require("../../models/User");
const TicketGroup = require("../../models/TicketGroup");

// The emails a requester receives about their ticket. Plain text, built only from what the requester
// may read: subject, description, status and public replies. Internal notes never come through here.

function portalLink(ticket) {
  const base = String(process.env.FRONTEND_URL || "").trim().replace(/\/+$/, "");
  return base ? `${base}/tickets/${ticket._id}` : "";
}

const when = (date) => new Date(date || Date.now()).toUTCString();
const shorten = (text, max = 1500) => (String(text).length > max ? `${String(text).slice(0, max)}…` : String(text));

function footer(ticket) {
  const link = portalLink(ticket);
  return `\n\n${link ? `View the ticket: ${link}` : "Open Tickets in the portal to see the full conversation."}\nPlease reply through the portal so your message is added to the ticket.`;
}

// Every email about one ticket shares a thread id, so mail apps group them into one conversation.
function threadHeaders(ticket) {
  const domain = /@([^\s>]+)/.exec(process.env.MAIL_FROM || process.env.SMTP_USER || "")?.[1] || "portal.local";
  const id = `<ticket-${ticket._id}@${domain}>`;
  return { References: id, "In-Reply-To": id };
}

// Who is handling the ticket, as the requester should see it.
async function supportTeam(ticket) {
  if (ticket.agentId) {
    const agent = await User.findById(ticket.agentId._id || ticket.agentId).select("firstName lastName username").lean();
    const name = `${agent?.firstName || ""} ${agent?.lastName || ""}`.trim() || agent?.username;
    if (name) return name;
  }
  if (ticket.groupId) {
    const group = await TicketGroup.findById(ticket.groupId._id || ticket.groupId).select("name").lean();
    if (group?.name) return group.name;
  }
  return "Support team";
}

const createdEmail = (ticket, statusLabel) => ({
  subject: `Your support ticket has been created — #${ticket.ticketKey}`,
  text: [
    "Thank you. Your support ticket has been created.",
    "",
    `Ticket number: ${ticket.ticketKey}`,
    `Subject: ${ticket.subject}`,
    `Created: ${when(ticket.createdAt)}`,
    `Status: ${statusLabel}`,
    "",
    "Description:",
    shorten(ticket.description),
  ].join("\n") + footer(ticket),
});

const statusEmail = (ticket, statusLabel, latest, team) => ({
  subject: `Update on your support ticket — #${ticket.ticketKey}`,
  text: [
    `Ticket number: ${ticket.ticketKey}`,
    `Subject: ${ticket.subject}`,
    `Status: ${statusLabel}`,
    `Latest update: ${latest}`,
    `Updated: ${when()}`,
    `Handled by: ${team}`,
  ].join("\n") + footer(ticket),
});

const replyEmail = (ticket, statusLabel, body, author) => ({
  subject: `New reply on your support ticket — #${ticket.ticketKey}`,
  text: [
    `${author} replied to your ticket ${ticket.ticketKey}:`,
    "",
    shorten(body, 5000),
    "",
    `Subject: ${ticket.subject}`,
    `Status: ${statusLabel}`,
  ].join("\n") + footer(ticket),
});

module.exports = { portalLink, threadHeaders, supportTeam, createdEmail, statusEmail, replyEmail };
