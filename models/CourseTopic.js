const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One portion of a course's syllabus. A course's topics are its total portion; a lecture
// that teaches one of them completes it for every student marked present.
const courseTopicSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    courseId: { type: ObjectId, ref: "Course", required: true },
    subject: { type: String, trim: true, default: "", maxlength: 200 },
    title: { type: String, required: true, trim: true, maxlength: 300 },
    order: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

courseTopicSchema.index({ organizationId: 1, courseId: 1, isActive: 1, order: 1 });

module.exports = tenantModel("CourseTopic", courseTopicSchema);
