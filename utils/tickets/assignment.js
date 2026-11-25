const TicketGroup = require("../../models/TicketGroup");
const User = require("../../models/User");
const { WORK_FIELDS, worksTickets } = require("./access");

// Round robin. The atomic increment gives each concurrent ticket its own turn.
// Returns null when the group doesn't auto-assign or has no active members.
async function nextAgent(organizationId, groupId) {
  if (!groupId) return null;
  const group = await TicketGroup.findOneAndUpdate(
    { _id: groupId, organizationId, isActive: true, autoAssign: true },
    { $inc: { assignCursor: 1 } },
    { new: true }
  ).select("memberIds assignCursor").lean();
  if (!group) return null;
  // Someone who lost Work Assigned Tickets after joining the group is skipped.
  const people = await User.find({ _id: { $in: group.memberIds }, organizationId, isActive: true }).select(WORK_FIELDS).lean();
  const active = new Set(people.filter(worksTickets).map((p) => String(p._id)));
  const members = group.memberIds.filter((id) => active.has(String(id)));
  return members.length ? members[(group.assignCursor - 1) % members.length] : null;
}

module.exports = { nextAgent };
