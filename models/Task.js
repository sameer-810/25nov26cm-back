const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const taskSchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    priority: {
      type: String,
      enum: ["low", "medium", "high", "urgent"],
      default: "medium",
    },
    status: {
      type: String,
      enum: ["todo", "in_progress", "completed", "blocked"],
      default: "todo",
    },
    deadline: { type: String, required: true },
    estimatedHours: { type: Number, default: 0, min: 0 },
    actualHours: { type: Number, default: 0, min: 0 },
    timeEntryIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "TimeEntry" }],
    completedAt: { type: Date },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

taskSchema.index({ organizationId: 1, status: 1 });
taskSchema.index({ projectId: 1, status: 1 });
taskSchema.index({ assignedTo: 1, status: 1 });
taskSchema.index({ assignedTo: 1, organizationId: 1 });
taskSchema.index({ assignedBy: 1, organizationId: 1 });
taskSchema.index({ projectId: 1, assignedTo: 1 });
taskSchema.index({ organizationId: 1, deadline: 1 });
taskSchema.index({ organizationId: 1, priority: 1, status: 1 });
taskSchema.index({ title: "text", description: "text" });

module.exports = tenantModel("Task", taskSchema);
