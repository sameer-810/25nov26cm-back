const Enquiry = require("../models/Enquiry");
const { eachDatabase } = require("../utils/tenancy");
const Organization = require("../models/Organization");
const { createNotification } = require("../utils/notifier");
const { getOrgToday } = require("../utils/orgTime");
const { OPEN_STATUSES } = require("../utils/leadStages");
const { sendDueReminders } = require("../utils/reminders");

const HOUR = 60 * 60 * 1000;

// Tells each telecaller once, on the day, which leads are due a follow-up.
// `remindedFor` holds the date already reminded, so hourly runs don't repeat it.
async function remindDueFollowUps(now = new Date()) {
  let sent = 0;
  const orgs = await Organization.find({ isActive: true, "features.crm": { $ne: false } }).select("_id").lean();
  for (const org of orgs) {
    const today = await getOrgToday(org._id, now);
    const due = await Enquiry.find({
      organizationId: org._id, isActive: true, assignedTo: { $ne: null },
      status: { $in: OPEN_STATUSES }, nextFollowUpDate: { $gt: "", $lte: today }, remindedFor: { $ne: today },
    }).select("name assignedTo nextFollowUpDate").limit(500).lean();
    for (const lead of due) {
      const claimed = await Enquiry.updateOne({ _id: lead._id, remindedFor: { $ne: today } }, { remindedFor: today });
      if (!claimed.modifiedCount) continue;
      await createNotification(lead.assignedTo, org._id, "enquiry", "Follow-up due", `${lead.name} (due ${lead.nextFollowUpDate})`, lead._id, {
        category: "reminder", meta: { kind: "lead", subject: lead.name, dueAt: lead.nextFollowUpDate, url: "/enquiries" },
      });
      sent += 1;
    }
  }
  return sent;
}

function startLeadJobs() {
  const run = () => eachDatabase(remindDueFollowUps, "lead reminders");
  run();
  setInterval(run, HOUR);
  // Timed reminders on leads and fee invoices (models/Reminder.js): checked every minute.
  setInterval(() => eachDatabase(sendDueReminders, "reminders"), 60 * 1000);
}

module.exports = { remindDueFollowUps, startLeadJobs };
