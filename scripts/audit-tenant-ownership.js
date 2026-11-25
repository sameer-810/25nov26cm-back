// Checks that every CRM and ticket record belongs to the organization its people belong to.
//
//   node scripts/audit-tenant-ownership.js            dry run: prints what would change and what needs a human
//   node scripts/audit-tenant-ownership.js --apply    writes the fixes whose ownership is certain
//
// A fix is "certain" only when the record's own references all point at one organization
// (a ticket's requester, an event's ticket, a notification's user). Anything else is flagged, never changed.
const path = require("path");
const mongoose = require("mongoose");

const User = require("../models/User");
const Organization = require("../models/Organization");
const Ticket = require("../models/Ticket");
const TicketEvent = require("../models/TicketEvent");
const TicketTask = require("../models/TicketTask");
const TicketTimeEntry = require("../models/TicketTimeEntry");
const TicketView = require("../models/TicketView");
const TicketGroup = require("../models/TicketGroup");
const Enquiry = require("../models/Enquiry");
const LeadEvent = require("../models/LeadEvent");
const LeadIntegration = require("../models/LeadIntegration");
const Notification = require("../models/Notification");

const same = (a, b) => String(a || "") === String(b || "");

async function auditTenantOwnership({ apply = false, log = () => {} } = {}) {
  const result = { checked: {}, fixable: [], flagged: [], applied: 0 };
  const orgs = new Set((await Organization.find().select("_id").lean()).map((o) => String(o._id)));
  const userOrg = new Map((await User.find().select("organizationId role").lean()).map((u) => [String(u._id), u.organizationId ? String(u.organizationId) : null]));
  const orgOf = (userId) => (userId ? userOrg.get(String(userId)) : undefined);
  const fix = (model, id, to, reason) => result.fixable.push({ model, id: String(id), to: String(to), reason });
  const flag = (model, id, reason) => result.flagged.push({ model, id: String(id), reason });

  // People named on a record must be in the record's organization.
  const checkPeople = (model, doc, fields) => {
    for (const field of fields) {
      const ids = [].concat(doc[field] || []);
      for (const id of ids) {
        const org = orgOf(id);
        if (org !== undefined && org !== null && !same(org, doc.organizationId)) flag(model, doc._id, `${field} ${id} belongs to organization ${org}`);
      }
    }
  };

  const ticketOrg = new Map();
  result.checked.Ticket = 0;
  for await (const t of Ticket.find().select("organizationId requesterId agentId cc watchers").lean()) {
    result.checked.Ticket += 1;
    const requesterOrg = orgOf(t.requesterId);
    if (!t.organizationId || !orgs.has(String(t.organizationId))) {
      if (requesterOrg) fix("Ticket", t._id, requesterOrg, "no organization; the requester's is used");
      else flag("Ticket", t._id, "no organization and the requester has none");
    } else checkPeople("Ticket", t, ["requesterId", "agentId", "cc", "watchers"]);
    ticketOrg.set(String(t._id), String(t.organizationId || requesterOrg || ""));
  }

  for (const [name, Model] of [["TicketEvent", TicketEvent], ["TicketTask", TicketTask], ["TicketTimeEntry", TicketTimeEntry]]) {
    result.checked[name] = 0;
    for await (const doc of Model.find().select("organizationId ticketId").lean()) {
      result.checked[name] += 1;
      const parent = ticketOrg.get(String(doc.ticketId));
      if (!parent) flag(name, doc._id, `ticket ${doc.ticketId} does not exist`);
      else if (!same(parent, doc.organizationId)) fix(name, doc._id, parent, "differs from its ticket's organization");
    }
  }

  result.checked.TicketView = 0;
  for await (const v of TicketView.find().select("organizationId userId").lean()) {
    result.checked.TicketView += 1;
    const org = orgOf(v.userId);
    if (org && !same(org, v.organizationId)) fix("TicketView", v._id, org, "differs from its owner's organization");
  }

  result.checked.TicketGroup = 0;
  for await (const g of TicketGroup.find().select("organizationId memberIds leadId").lean()) {
    result.checked.TicketGroup += 1;
    checkPeople("TicketGroup", g, ["memberIds", "leadId"]);
  }

  result.checked.Enquiry = 0;
  for await (const e of Enquiry.find().select("organizationId createdBy assignedTo ticketId").lean()) {
    result.checked.Enquiry += 1;
    if (!e.organizationId || !orgs.has(String(e.organizationId))) {
      const candidates = new Set([orgOf(e.createdBy), orgOf(e.assignedTo)].filter(Boolean));
      if (candidates.size === 1) fix("Enquiry", e._id, [...candidates][0], "no organization; its creator's and assignee's agree");
      else flag("Enquiry", e._id, candidates.size ? "no organization and its people are in different organizations" : "no organization and no known people");
      continue;
    }
    checkPeople("Enquiry", e, ["createdBy", "assignedTo"]);
    if (e.ticketId && ticketOrg.has(String(e.ticketId)) && !same(ticketOrg.get(String(e.ticketId)), e.organizationId)) flag("Enquiry", e._id, `linked ticket ${e.ticketId} is in another organization`);
  }

  const integrationOrg = new Map();
  result.checked.LeadIntegration = 0;
  for await (const i of LeadIntegration.find().select("organizationId createdBy defaultAssignee").lean()) {
    result.checked.LeadIntegration += 1;
    integrationOrg.set(String(i._id), String(i.organizationId));
    checkPeople("LeadIntegration", i, ["createdBy", "defaultAssignee"]);
  }

  result.checked.LeadEvent = 0;
  for await (const ev of LeadEvent.find().select("organizationId integrationId").lean()) {
    result.checked.LeadEvent += 1;
    const parent = integrationOrg.get(String(ev.integrationId));
    if (!parent) flag("LeadEvent", ev._id, `lead source ${ev.integrationId} does not exist`);
    else if (!same(parent, ev.organizationId)) fix("LeadEvent", ev._id, parent, "differs from its lead source's organization");
  }

  result.checked.Notification = 0;
  for await (const n of Notification.find().select("organizationId userId").lean()) {
    result.checked.Notification += 1;
    const org = orgOf(n.userId);
    if (org === undefined) flag("Notification", n._id, `user ${n.userId} does not exist`);
    else if (!org) continue; // the superadmin's own notifications have no organization
    else if (!n.organizationId) fix("Notification", n._id, org, "no organization; its user's is used");
    else if (!same(org, n.organizationId)) flag("Notification", n._id, `user ${n.userId} belongs to organization ${org}`);
  }

  if (apply) {
    const models = { Ticket, TicketEvent, TicketTask, TicketTimeEntry, TicketView, Enquiry, LeadEvent, Notification };
    for (const item of result.fixable) {
      await models[item.model].updateOne({ _id: item.id }, { $set: { organizationId: new mongoose.Types.ObjectId(item.to) } });
      result.applied += 1;
    }
  }
  log(result);
  return result;
}

async function main() {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
  const apply = process.argv.includes("--apply");
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const result = await auditTenantOwnership({ apply });
    console.log("Checked:", result.checked);
    console.log(`${apply ? "Fixed" : "Would fix"} ${result.fixable.length} record(s):`);
    for (const f of result.fixable) console.log(`  ${f.model} ${f.id} -> organization ${f.to} (${f.reason})`);
    console.log(`Flagged for manual review: ${result.flagged.length}`);
    for (const f of result.flagged) console.log(`  ${f.model} ${f.id}: ${f.reason}`);
    if (!apply && result.fixable.length) console.log("Re-run with --apply to write the fixes above.");
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

module.exports = { auditTenantOwnership };
