// Leave types shared by the Leave and LeavePolicy models. "paid"/"unpaid" are
// kept because policies created before the lists were aligned may use them.
const LEAVE_TYPES = ["sick", "casual", "personal", "vacation", "other", "paid", "unpaid"];
const HALF_DAY_PERIODS = ["morning", "afternoon"];

module.exports = { LEAVE_TYPES, HALF_DAY_PERIODS };
