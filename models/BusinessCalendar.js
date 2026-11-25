const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const businessCalendarSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    timezone: { type: String, required: true },
    hours: [
      {
        _id: false,
        day: { type: Number, min: 0, max: 6, required: true }, // 0 = Sunday
        start: { type: String, match: TIME, required: true },
        end: { type: String, match: TIME, required: true },
      },
    ],
    holidays: [
      {
        _id: false,
        date: { type: String, match: /^\d{4}-\d{2}-\d{2}$/, required: true },
        name: { type: String, trim: true, maxlength: 80 },
      },
    ],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

businessCalendarSchema.index({ organizationId: 1, name: 1 }, { unique: true });

module.exports = tenantModel("BusinessCalendar", businessCalendarSchema);
