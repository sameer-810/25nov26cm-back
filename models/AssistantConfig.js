const mongoose = require("mongoose");

// Platform-wide overrides of the AI_* environment settings. The API key is
// deliberately absent: it lives in the environment only.
const assistantConfigSchema = new mongoose.Schema(
  {
    key: { type: String, default: "platform", unique: true },
    model: { type: String, trim: true, maxlength: 100 },
    maxTokens: { type: Number, min: 100, max: 8000 },
    temperature: { type: Number, min: 0, max: 1 },
  },
  { timestamps: true }
);

module.exports = mongoose.model("AssistantConfig", assistantConfigSchema);
