const Ticket = require("../models/Ticket");
const TicketAutomation = require("../models/TicketAutomation");
const { runRule } = require("../utils/tickets/automation");

const HOUR = 60 * 60 * 1000;
const MAX_PER_RULE = 500; // The rest wait for the next run.

const anchorTime = (ticket, anchor) => anchor.split(".").reduce((value, part) => value?.[part], ticket);

// ponytail: walks every matching ticket for each rule on each run, and each ticket
// already handled costs a failed insert. Fine for thousands of tickets; add a
// "last run" marker per rule if this becomes slow.
async function runRuleOnTickets(rule, now) {
  const { anchor, afterHours } = rule.schedule;
  const filter = {
    organizationId: rule.organizationId,
    isArchived: false,
    statusType: { $ne: "closed" },
    [anchor]: { $ne: null, $lte: new Date(now.getTime() - afterHours * HOUR) },
  };
  for (const condition of rule.conditions) filter[condition.field] = condition.value;
  let ran = 0;
  for await (const ticket of Ticket.find(filter).cursor()) {
    // The key holds the anchor time, so a ticket fires once for each time it reaches
    // the rule, however often the job runs and however many instances run it.
    const runKey = `${rule._id}:${ticket._id}:scheduled:${anchorTime(ticket, anchor).getTime()}`;
    if (await runRule(rule, ticket, "scheduled", runKey)) ran += 1;
    if (ran >= MAX_PER_RULE) break;
  }
}

async function runScheduledRules(now = new Date()) {
  const rules = await TicketAutomation.find({ event: "scheduled", isActive: true, "schedule.anchor": { $ne: null } }).lean();
  for (const rule of rules) await runRuleOnTickets(rule, now);
}

module.exports = { runScheduledRules };
