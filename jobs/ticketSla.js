const Ticket = require("../models/Ticket");
const { eachDatabase } = require("../utils/tenancy");
const SlaPolicy = require("../models/SlaPolicy");
const { recordEvent } = require("../utils/tickets/lifecycle");
const { deliver, workers, adminIds, groupLead } = require("../utils/tickets/notify");
const { runAutomations } = require("../utils/tickets/automation");
const { runScheduledRules } = require("./ticketSchedule");

const MINUTE = 60 * 1000;
const LOOK_AHEAD = 7 * 24 * 60 * MINUTE; // The longest warning a policy can set.
const BATCH = 500;
const CLOCKS = [
  { due: "firstResponseDueAt", warned: "firstResponseWarnedAt", breached: "firstResponseBreachedAt", label: "first response", extra: { firstResponseAt: null } },
  { due: "resolutionDueAt", warned: "resolutionWarnedAt", breached: "resolutionBreachedAt", label: "resolution", extra: {} },
];

// Stamps a flag only if nobody else has, so two instances can't both act on it.
async function claim(ticket, clock, flag, now) {
  const { modifiedCount } = await Ticket.updateOne(
    { _id: ticket._id, [`sla.${flag}`]: null, [`sla.${clock.due}`]: ticket.sla[clock.due] },
    { $set: { [`sla.${flag}`]: now } }
  );
  return modifiedCount === 1;
}

async function escalate(ticket, policy) {
  if (!policy?.escalateToGroupId || String(ticket.groupId) === String(policy.escalateToGroupId)) return;
  const from = ticket.groupId || null;
  await Ticket.updateOne({ _id: ticket._id }, { $set: { groupId: policy.escalateToGroupId } });
  ticket.groupId = policy.escalateToGroupId;
  await recordEvent(ticket, "assignment", null, { meta: { from: { groupId: from }, to: { groupId: policy.escalateToGroupId }, reason: "sla_breach" } });
}

async function checkClock(clock, policies, now) {
  const tickets = await Ticket.find({
    statusType: "open",
    isArchived: false,
    "sla.pausedAt": null,
    [`sla.${clock.breached}`]: null,
    [`sla.${clock.due}`]: { $ne: null, $lte: new Date(now.getTime() + LOOK_AHEAD) },
    ...clock.extra,
  }).sort({ [`sla.${clock.due}`]: 1 }).limit(BATCH);

  for (const ticket of tickets) {
    const policy = policies.get(String(ticket.sla.policyId));
    const due = ticket.sla[clock.due];
    const dueMs = due.getTime();
    const occurrence = `${clock.label}:${dueMs}`;

    if (dueMs <= now.getTime()) {
      if (!(await claim(ticket, clock, clock.breached, now))) continue;
      await escalate(ticket, policy);
      await recordEvent(ticket, "sla", null, { body: `The ${clock.label} deadline passed` });
      await deliver(ticket, `breach:${occurrence}`, `SLA breached on ${ticket.ticketKey}`, `The ${clock.label} deadline passed: ${ticket.subject}`,
        [...(await workers(ticket)), await groupLead(ticket), ...(await adminIds(ticket.organizationId))]);
      await runAutomations(ticket, "sla_breached", occurrence);
    } else if (dueMs - (policy?.warnBeforeMinutes ?? 0) * MINUTE <= now.getTime() && !ticket.sla[clock.warned]) {
      if (!(await claim(ticket, clock, clock.warned, now))) continue;
      await deliver(ticket, `warning:${occurrence}`, `SLA warning on ${ticket.ticketKey}`, `The ${clock.label} deadline is near: ${ticket.subject}`, await workers(ticket));
      await runAutomations(ticket, "sla_warning", occurrence);
    }
  }
}

async function runTicketSla(now = new Date()) {
  const policies = new Map((await SlaPolicy.find().select("warnBeforeMinutes escalateToGroupId").lean()).map((p) => [String(p._id), p]));
  for (const clock of CLOCKS) await checkClock(clock, policies, now);
}

function startTicketJobs() {
  const run = () => eachDatabase(() => runTicketSla(), "ticket SLA");
  setTimeout(run, 30 * 1000);
  setInterval(run, 60 * 1000);
  const runScheduled = () => eachDatabase(() => runScheduledRules(), "ticket schedule");
  setInterval(runScheduled, 5 * 60 * 1000);
}

module.exports = { runTicketSla, startTicketJobs };
