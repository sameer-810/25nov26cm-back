const Ticket = require("../../models/Ticket");
const { httpError, isObjectId } = require("../../utils/identity");
const access = require("../../utils/tickets/access");
const { agentOnlyKeys } = require("../../utils/tickets/fields");

async function loadTicket(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Ticket not found");
  const ctx = await access.ticketContext(req.user);
  const visible = await access.visibilityFilter(req.user, ctx);
  const ticket = await Ticket.findOne({ ...visible, _id: req.params.id });
  if (!ticket) throw httpError(404, "Ticket not found");
  return { ticket, manages: access.canManage(ticket, req.user, ctx), ctx };
}

function requireManage(manages) {
  if (!manages) throw httpError(403, "Only agents can do this");
}

// One ticket as this reader may receive it.
async function viewOf(ticket, manages) {
  return manages ? ticket : access.forViewer(ticket, false, await agentOnlyKeys(ticket.organizationId));
}

module.exports = { loadTicket, requireManage, viewOf };
