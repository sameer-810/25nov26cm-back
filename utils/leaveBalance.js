// Leave balances, always worked out from the leave records themselves: nothing is stored, so an
// approval, edit, cancellation or deletion can never be counted twice or missed.
//
// A policy (models/LeavePolicy) sets a yearly allowance for one leave type. It applies to one year
// (`year`) or every year (`year: null`), and to everyone (`userIds` empty) or to chosen people.
// The most specific matching policy wins: this year's over every year's, chosen people's over everyone's.
const { daysInclusive } = require("./dates");

const COUNTED = ["pending", "approved"];

// Days of a leave that fall inside the calendar year; a leave across New Year is split.
function daysInYear(leave, year) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  if (leave.endDate < from || leave.startDate > to) return 0;
  if (leave.isHalfDay) return 0.5;
  return daysInclusive(leave.startDate < from ? from : leave.startDate, leave.endDate > to ? to : leave.endDate);
}

const appliesTo = (policy, userId) => !policy.userIds?.length || policy.userIds.some((id) => String(id) === String(userId));

function policyFor(policies, leaveType, userId, year) {
  let best = null;
  let bestScore = -1;
  for (const p of policies) {
    if (p.leaveType !== leaveType || !p.isActive) continue;
    if (p.year != null && p.year !== year) continue;
    if (!appliesTo(p, userId)) continue;
    const score = (p.year === year ? 2 : 0) + (p.userIds?.length ? 1 : 0);
    if (score > bestScore) { best = p; bestScore = score; }
  }
  return best;
}

const sumDays = (leaves, status, year) => leaves.filter((l) => l.status === status).reduce((s, l) => s + daysInYear(l, year), 0);

// One person's balance for one leave type and year. `leaves` are that person's leaves of that type.
// An allowance of 0 means no limit: nothing is remaining or carried.
function typeBalance(policies, leaves, leaveType, userId, year) {
  const policy = policyFor(policies, leaveType, userId, year);
  const allowance = policy?.yearlyLimit || 0;
  const taken = sumDays(leaves, "approved", year);
  const pending = sumDays(leaves, "pending", year);
  // ponytail: carries one year back only (last year's own carry is not added again); chain it if multi-year carry is wanted.
  const last = policyFor(policies, leaveType, userId, year - 1);
  const carried = allowance > 0 && last?.carryForward && last.yearlyLimit > 0
    ? Math.max(0, last.yearlyLimit - sumDays(leaves, "approved", year - 1))
    : 0;
  return {
    leaveType,
    allowance,
    carried,
    taken,
    pending,
    remaining: allowance > 0 ? allowance + carried - taken : null,
    limited: allowance > 0,
  };
}

// Every type that has a policy for the person, or leave in the year.
function balanceFor(policies, leaves, userId, year) {
  const mine = leaves.filter((l) => String(l.userId?._id || l.userId) === String(userId) && COUNTED.includes(l.status));
  const types = new Set([
    ...policies.filter((p) => p.isActive && (p.year == null || p.year === year) && appliesTo(p, userId)).map((p) => p.leaveType),
    ...mine.filter((l) => daysInYear(l, year) > 0).map((l) => l.leaveType),
  ]);
  const byType = [...types].sort().map((t) => typeBalance(policies, mine.filter((l) => l.leaveType === t), t, userId, year));
  const limited = byType.filter((b) => b.limited);
  return {
    year,
    byType,
    allowance: limited.reduce((s, b) => s + b.allowance + b.carried, 0),
    taken: byType.reduce((s, b) => s + b.taken, 0),
    pending: byType.reduce((s, b) => s + b.pending, 0),
    remaining: limited.reduce((s, b) => s + b.remaining, 0),
    hasAllowance: limited.length > 0,
  };
}

// The leaves a balance for `year` needs (that year and the one before, for carry forward).
const yearLeavesFilter = (year) => ({
  status: { $in: COUNTED },
  startDate: { $lte: `${year}-12-31` },
  endDate: { $gte: `${year - 1}-01-01` },
});

module.exports = { daysInYear, policyFor, typeBalance, balanceFor, yearLeavesFilter };
