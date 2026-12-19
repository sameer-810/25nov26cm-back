// Finding and filling placeholders: pure functions, no server.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const PizZip = require("pizzip");
const { fillHtml, fillDocx, findPlaceholders, htmlValue, docxValue } = require("../utils/placeholders");

const docxOf = (parts) => {
  const zip = new PizZip();
  for (const [name, xml] of Object.entries(parts)) zip.file(name, xml);
  return zip.generate({ type: "nodebuffer" });
};
const body = (xml) => ({ "word/document.xml": `<w:document><w:body>${xml}</w:body></w:document>` });
const part = (buffer, name = "word/document.xml") => new PizZip(buffer).file(name).asText();
const find = (html) => findPlaceholders(Buffer.from(html), "html");
const fill = (html, data) => fillHtml(html, (key) => htmlValue(data[key] ?? ""));

test("any name is found once, in order; code that isn't a placeholder is left alone", () => {
  assert.deepEqual(find("<p>{{name}} {{ Joining Date }} {{company-name}} {{name}} {{first_name}} {{वेतन}} {{&nbsp;city&nbsp;}}</p>"),
    ["name", "Joining Date", "company-name", "first_name", "वेतन", "city"]);
  const code = "<style>@media print{a{b:c}}</style><script>if(a){{go();}}</script><p>{{}} {single}</p>";
  assert.deepEqual(find(code), []);
  assert.equal(fill(code, {}), code);
  assert.deepEqual(find("<!-- write {{anything}} here --><p>{{name}}</p>"), ["name"]);
});

test("HTML: repeated, in tables and attributes, and split by formatting; the design is untouched", () => {
  const html = '<style>td{color:red}</style><table title="{{name}}"><tr><td>{{name}}</td><td>{{<b>sal</b>ary}}</td></tr></table>';
  assert.deepEqual(find(html), ["name", "salary"]);
  assert.equal(fill(html, { name: "A & B", salary: "5" }), '<style>td{color:red}</style><table title="A &amp; B"><tr><td>A &amp; B</td><td>5<b></b></td></tr></table>');
  assert.deepEqual(find("<td>{{na</td><td>me}}</td>"), [], "pieces of different cells never join");
});

test("typed values are escaped and can't become placeholders", () => {
  assert.equal(fill("<p>{{a}}</p>", { a: "<img onerror=x>{{b}}\nline", b: "SECRET" }), "<p>&lt;img onerror=x&gt;&#123;&#123;b}}<br>line</p>");
});

test("DOCX: split runs, tables, headers and footers; formatting stays", () => {
  const run = (text, props = "") => `<w:r>${props}<w:t>${text}</w:t></w:r>`;
  const file = docxOf({
    ...body(`<w:p>${run("Dear {")}${run("{na", "<w:rPr><w:b/></w:rPr>")}<w:proofErr w:type="x"/>${run("me}")}${run("}, pay {{salary}} or {{salary}}")}</w:p><w:tbl><w:tr><w:tc><w:p>${run("{{Joining Date}}")}</w:p></w:tc></w:tr></w:tbl>`),
    "word/header1.xml": `<w:hdr><w:p>${run("{{company}}")}</w:p></w:hdr>`,
    "word/footer2.xml": `<w:ftr><w:p>${run("{{city}}")}</w:p></w:ftr>`,
  });
  assert.deepEqual(findPlaceholders(file, "docx").sort(), ["Joining Date", "city", "company", "name", "salary"]);
  const data = { name: "R&D <x>", salary: "50", "Joining Date": "1 May", company: "NF", city: "Pune\nIndia" };
  const out = fillDocx(file, (key) => docxValue(data[key]));
  const xml = part(out);
  assert.equal(xml.replace(/<[^>]+>/g, ""), "Dear R&amp;D &lt;x&gt;, pay 50 or 501 May");
  assert.ok(xml.includes("<w:rPr><w:b/></w:rPr>") && xml.includes("<w:tbl>"));
  for (const tag of ["w:r", "w:p", "w:t", "w:tc"]) assert.equal(xml.split(`</${tag}>`).length, xml.match(new RegExp(`<${tag}[ >]`, "g")).length + 1, `${tag} balanced`);
  assert.ok(part(out, "word/header1.xml").includes(">NF<"));
  assert.ok(part(out, "word/footer2.xml").includes('Pune</w:t><w:br/><w:t xml:space="preserve">India'));
});
