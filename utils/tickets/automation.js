const TicketAutomation = require("../../models/TicketAutomation");
const TicketAutomationRun = require("../../models/TicketAutomationRun");
const TicketGroup = require("../../models/TicketGroup");
const User = require("../../models/User");
const { getConfig } = require("./config");
const { applySla, applyStatus, recordEvent } = require("./lifecycle");
const { deliver, adminIds, groupLead } = require("./notify");
const { nextAgent } = require("./assignment");

const LEVELS = ["low", "medium", "high", "urgent"];

const matches = (rule, ticket) => rule.conditions.every((c) => String(ticket[c.field] ?? "") === c.value);

async function applyAction(ticket, action, rule, runKey) {
  const message = `${ticket.ticketKey}: ${ticket.subject}`;
  const title = `Automation: ${rule.name}`;
  switch (action.type) {
    case "set_status":
      await applyStatus(ticket, await getConfig(ticket.organizationId), action.value);
      break;
    case "set_priority":
      if (!LEVELS.includes(action.value)) throw new Error("Unknown priority");
      ticket.priority = action.value;
      await applySla(ticket);
      break;
    case "assign_group": {
      if (!(await TicketGroup.exists({ _id: action.value, organizationId: ticket.organizationId, isActive: true }))) throw new Error("Unknown group");
      ticket.groupId = action.value;
      if (!ticket.agentId) ticket.agentId = (await nextAgent(ticket.organizationId, action.value)) || undefined;
      await applySla(ticket);
      break;
    }
    case "assign_agent": {
      if (!(await User.exists({ _id: action.value, organizationId: ticket.organizationId, isActive: true }))) throw new Error("Unknown agent");
      ticket.agentId = action.value;
      break;
    }
    case "add_tag":
      if (action.value && !ticket.tags.includes(action.value)) ticket.tags.push(action.value);
      break;
    case "notify_lead":
      await deliver(ticket, runKey, title, message, [await groupLead(ticket)]);
      break;
    case "notify_admins":
      await deliver(ticket, runKey, title, message, await adminIds(ticket.organizationId));
      break;
    case "notify_user":
      await deliver(ticket, runKey, title, message, [action.value]);
      break;
    default:
      throw new Error("Unknown action");
  }
}

// Claims the run key, then applies the rule. Returns false if the key was already
// used, which is how a repeat of one occurrence is stopped. Rule actions don't raise
// further events, so rules can't trigger each other in a loop.
async function runRule(rule, ticket, event, runKey) {
  const run = await TicketAutomationRun.create({
    organizationId: ticket.organizationId, automationId: rule._id, ticketId: ticket._id, event, runKey,
  }).catch((err) => {
    if (err.code === 11000) return null;
    throw err;
  });
  if (!run) return false;
  try {
    for (const action of rule.actions) await applyAction(ticket, action, rule, runKey);
    await ticket.save();
    await recordEvent(ticket, "automation", null, { body: rule.name, meta: { event } });
    run.status = "success";
  } catch (err) {
    console.error("Ticket automation error:", err.message);
    run.status = "failed";
    run.error = String(err.message).slice(0, 300);
  }
  await run.save();
  return true;
}

// Runs matching rules for one occurrence of an event.
async function runAutomations(ticket, event, occurrence) {
  const rules = await TicketAutomation.find({ organizationId: ticket.organizationId, event, isActive: true }).sort({ createdAt: 1 });
  for (const rule of rules) {
    if (matches(rule, ticket)) await runRule(rule, ticket, event, `${rule._id}:${ticket._id}:${event}:${occurrence}`);
  }
}

module.exports = { runAutomations, runRule, applyAction };
