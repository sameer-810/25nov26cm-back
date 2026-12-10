const crypto = require("crypto");
const Enquiry = require("../models/Enquiry");
const LeadEvent = require("../models/LeadEvent");
const LeadIntegration = require("../models/LeadIntegration");
const User = require("../models/User");
const { createNotification, notifyMultiple } = require("./notifier");
const { nextAssignee } = require("./leadRotation");

const GRAPH_VERSION = () => process.env.META_GRAPH_VERSION || "v21.0";
const key = () => crypto.createHash("sha256").update(String(process.env.SESSION_SECRET)).digest();

const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

function encrypt(values) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((part) => part.toString("base64")).join(".");
}

function decrypt(stored) {
  if (!stored) return {};
  const [iv, tag, data] = stored.split(".").map((part) => Buffer.from(part, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
}

const phoneKey = (phone) => String(phone || "").replace(/\D/g, "").slice(-10);

// Phone numbers compare on their last 10 digits, so +91 and 0 prefixes still match.
function duplicateFilter(organizationId, { phone, email }, excludeId) {
  const or = [];
  const digits = phoneKey(phone);
  if (digits.length >= 7) or.push({ phone: new RegExp(`${digits.split("").join("\\D*")}$`) });
  if (email) or.push({ email: String(email).toLowerCase().trim() });
  if (!or.length) return null;
  return { organizationId, isActive: true, $or: or, ...(excludeId ? { _id: { $ne: excludeId } } : {}) };
}

async function findDuplicate(organizationId, contact, excludeId) {
  const filter = duplicateFilter(organizationId, contact, excludeId);
  return filter ? Enquiry.findOne(filter).select("name phone email status") : null;
}

// Pulls one field by the admin's mapping, then by common names.
function pick(fields, mapped, names) {
  const wanted = [mapped, ...names].filter(Boolean).map((n) => String(n).toLowerCase());
  const found = Object.keys(fields).find((name) => wanted.includes(name.toLowerCase()));
  return found ? String(fields[found] ?? "").trim() : "";
}

function contactFrom(fields, map = {}) {
  const first = pick(fields, "", ["first_name", "firstname"]);
  const last = pick(fields, "", ["last_name", "lastname"]);
  return {
    name: pick(fields, map.name, ["full_name", "fullname", "name", "your_name"]) || `${first} ${last}`.trim(),
    phone: pick(fields, map.phone, ["phone_number", "phone", "mobile", "user_phone", "whatsapp_number"]),
    email: pick(fields, map.email, ["email", "email_address", "user_email"]),
  };
}

// Records the submission once, then creates a lead or adds to the existing one. A delivery
// that failed before is taken up again, so a retry from the provider (or the admin) recovers it.
async function receiveLead(integration, { externalId, fields, source, campaign = {}, note = "" }) {
  const id = String(externalId).slice(0, 200);
  let event;
  try {
    event = await LeadEvent.create({ organizationId: integration.organizationId, integrationId: integration._id, externalId: id });
  } catch (err) {
    if (err.code !== 11000) throw err;
    event = await LeadEvent.findOneAndUpdate({ integrationId: integration._id, externalId: id, status: "failed" }, { $set: { status: "received", error: "" } }, { new: true });
    if (!event) return { duplicateDelivery: true };
  }
  const finish = (status, extra = {}) => LeadEvent.updateOne({ _id: event._id }, { $set: { status, ...extra } });
  try {
    const contact = contactFrom(fields, integration.fieldMap);
    if (!contact.phone && !contact.email) throw new Error("The submission has no phone number or email");
    const author = { authorId: integration.createdBy, authorName: `${integration.provider} integration` };
    const existing = await findDuplicate(integration.organizationId, contact);
    if (existing) {
      await Enquiry.updateOne({ _id: existing._id }, { $push: { notes: { ...author, body: `New submission from ${source}. ${note}`.trim().slice(0, 2000) } } });
      await finish("merged", { enquiryId: existing._id });
      await LeadIntegration.updateOne({ _id: integration._id }, { $set: { lastReceivedAt: new Date(), lastError: "" } });
      return { enquiryId: existing._id, merged: true };
    }
    const enquiry = await Enquiry.create({
      organizationId: integration.organizationId,
      name: (contact.name || contact.phone || contact.email).slice(0, 120),
      phone: contact.phone.slice(0, 40),
      email: contact.email,
      source,
      campaign,
      // The source's default person, otherwise the next in the round-robin.
      assignedTo: integration.defaultAssignee || (await nextAssignee(integration.organizationId)) || undefined,
      notes: note ? [{ ...author, body: note.slice(0, 2000) }] : [],
      createdBy: integration.createdBy,
    });
    if (enquiry.assignedTo) await createNotification(enquiry.assignedTo, enquiry.organizationId, "enquiry", "New lead assigned to you", enquiry.name, enquiry._id);
    await notifyNewLead(enquiry);
    await finish("created", { enquiryId: enquiry._id });
    await LeadIntegration.updateOne({ _id: integration._id }, { $set: { lastReceivedAt: new Date(), lastError: "" } });
    return { enquiryId: enquiry._id };
  } catch (err) {
    await finish("failed", { error: err.message.slice(0, 500) });
    await LeadIntegration.updateOne({ _id: integration._id }, { $set: { lastError: err.message.slice(0, 500) } });
    return { failed: true };
  }
}

// A delivery we couldn't process, kept so the admin sees it and a retry can pick it up.
async function recordFailedDelivery(integration, externalId, message) {
  const id = String(externalId).slice(0, 200);
  const error = String(message).slice(0, 500);
  await LeadEvent.updateOne(
    { integrationId: integration._id, externalId: id, status: { $in: ["received", "failed"] } },
    { $set: { status: "failed", error }, $setOnInsert: { organizationId: integration.organizationId } },
    { upsert: true },
  ).catch((err) => { if (err.code !== 11000) throw err; });
  await LeadIntegration.updateOne({ _id: integration._id }, { $set: { lastError: error } });
}

// Meta sends only an id, so the lead's answers are read back from its Graph API.
async function fetchMetaLead(leadgenId, accessToken) {
  const url = `${process.env.META_GRAPH_URL || "https://graph.facebook.com"}/${GRAPH_VERSION()}/${encodeURIComponent(leadgenId)}?fields=field_data,campaign_name,adset_name,ad_name,form_id,platform`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Meta lead lookup failed with status ${res.status}`);
  const lead = await res.json();
  return {
    fields: Object.fromEntries((lead.field_data || []).map((f) => [f.name, f.values?.[0] ?? ""])),
    source: lead.platform === "ig" ? "instagram_ads" : "meta_ads",
    campaign: { name: lead.campaign_name, adSet: lead.adset_name, ad: lead.ad_name, form: lead.form_id },
  };
}

// A new enquiry reaches the people who hand leads out: managers and anyone with "All Leads" (e.g. an
// Arranger). They can claim it or assign it. The person who entered it, and its assignee, are skipped.
async function notifyNewLead(enquiry, actorId) {
  const skip = [actorId, enquiry.assignedTo].filter(Boolean).map(String);
  const people = await User.find({
    organizationId: enquiry.organizationId, isActive: true,
    $or: [{ role: "manager" }, { extraRoles: "manager" }, { access: "crmAllLeads" }],
  }).select("_id").limit(200).lean();
  const ids = people.map((p) => p._id).filter((id) => !skip.includes(String(id)));
  if (ids.length) await notifyMultiple(ids, enquiry.organizationId, "enquiry", "New enquiry", `${enquiry.name}${enquiry.assignedTo ? "" : " · unassigned, claim or assign it"}`, enquiry._id);
}

module.exports = { notifyNewLead, hashToken, safeEqual, encrypt, decrypt, phoneKey, findDuplicate, contactFrom, receiveLead, recordFailedDelivery, fetchMetaLead };
