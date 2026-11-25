// Lead statuses and the stage each one belongs to, as in Baker CRM. A stage is
// never stored: it is always worked out from the status, so the two can't disagree.
const STAGES = {
  cold: ["new", "not_answered", "busy", "visa_rejected"],
  hot: [
    "answered", "follow_up", "meeting_scheduled", "meeting_done", "agreement_pending", "agreement_done", "payment_pending",
    "payment_done", "documentation", "completed", "no_show", "appointment_booked", "visa_granted", "nif_done",
    "incorporation_done", "decision_pending", "endorsement_granted",
  ],
  dead: ["not_interested", "not_eligible", "wrong_number", "refunded"],
};
const STATUSES = [...STAGES.cold, ...STAGES.hot, ...STAGES.dead];
// Rows saved before the Baker statuses arrived keep their value and map onto a stage.
const LEGACY_STATUSES = ["contacted", "converted", "lost"];
const LEGACY_STAGE = { contacted: "hot", converted: "hot", lost: "dead" };

const stageOf = (status) => Object.keys(STAGES).find((stage) => STAGES[stage].includes(status)) || LEGACY_STAGE[status] || "cold";
const statusesOf = (stage) => [...(STAGES[stage] || []), ...LEGACY_STATUSES.filter((s) => LEGACY_STAGE[s] === stage)];
// Leads still being worked: everything outside the dead stage that hasn't completed.
const OPEN_STATUSES = [...STATUSES, ...LEGACY_STATUSES].filter((s) => stageOf(s) !== "dead" && !["completed", "converted"].includes(s));

module.exports = { STAGES, STATUSES, LEGACY_STATUSES, OPEN_STATUSES, stageOf, statusesOf };
