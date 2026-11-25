// Loads the User Guide into the assistant's platform knowledge base.
// Usage: node scripts/seed-assistant-knowledge.js <guide.html> [--apply]
// Without --apply it only reports what it would do. Re-running replaces articles by title.
require("dotenv").config();
const fs = require("fs");
const mongoose = require("mongoose");
const KnowledgeArticle = require("../models/KnowledgeArticle");
const { indexArticle } = require("../utils/assistant/knowledge");

const STAFF = ["org_admin", "manager", "teacher"];
const VISIBILITY = {
  "Fingerprint (biometric) attendance": { roles: ["org_admin"] },
  "Attendance settings": { roles: STAFF },
  Members: { roles: STAFF },
  "Reimbursements (companies)": { orgTypes: ["company"], roles: ["org_admin", "manager", "employee"] },
  "WhatsApp notifications": { orgTypes: ["academy"], roles: STAFF },
  Classes: { roles: STAFF },
  "MCQ tests (academies)": { orgTypes: ["academy"], roles: ["org_admin", "teacher", "student"] },
  "Organizations (Super Admin)": { roles: ["superadmin"] },
  "Leads (CRM)": { roles: [...STAFF, "employee"] },
  "Admissions (academies)": { orgTypes: ["academy"], roles: ["org_admin", "manager"] },
  "Fees (academies)": { orgTypes: ["academy"], roles: ["org_admin", "manager", "student"] },
  "Lectures (academies)": { orgTypes: ["academy"], roles: [...STAFF, "student"] },
};

function decode(text) {
  return text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&rarr;/g, ">").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"');
}

function toText(html) {
  return decode(html
    .replace(/<(style|script)[\s\S]*?<\/\1>/g, "")
    .replace(/<\/(p|h\d|tr|div|ul|ol|table)>/g, "\n\n")
    .replace(/<li[^>]*>/g, "- ")
    .replace(/<\/(li|td|th)>/g, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sections(html) {
  const parts = html.split(/<h2[^>]*>/).slice(1);
  return parts
    .map((part) => {
      const end = part.indexOf("</h2>");
      return { title: toText(part.slice(0, end)).replace(/^\d+\.\s*/, ""), body: toText(part.slice(end + 5)) };
    })
    .filter((s) => s.title !== "Contents" && s.body);
}

async function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) throw new Error("Pass the path of the guide's HTML file");
  const list = sections(fs.readFileSync(file, "utf8"));
  console.log(`${list.length} sections`);
  if (flag !== "--apply") {
    list.forEach((s) => console.log(`- ${s.title} (${s.body.length} characters)`));
    return;
  }
  await mongoose.connect(process.env.MONGODB_URI);
  for (const section of list) {
    const article = await KnowledgeArticle.findOneAndUpdate(
      { organizationId: null, title: section.title },
      { body: section.body, category: "User Guide", status: "published", isActive: true, roles: [], orgTypes: [], ...VISIBILITY[section.title] },
      { upsert: true, new: true }
    );
    await indexArticle(article);
    console.log(`Indexed ${article.title}: ${article.indexState}`);
  }
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
