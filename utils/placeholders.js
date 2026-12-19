const PizZip = require("pizzip");
const { escapeHtml, escapeXml } = require("./uploads");

// One walk over a template both finds its placeholders and fills them in, so the form can never
// ask for a field the document doesn't use, or miss one it does.

// {{name}}, {{ Joining Date }}, {{company-name}}: any name of letters, digits, spaces and _ . - / '
const NAME = "[\\p{L}\\p{N}_](?:[\\p{L}\\p{M}\\p{N}_ .'/-]{0,58}[\\p{L}\\p{M}\\p{N}_])?";
const SPACE = "(?:\\s|&nbsp;|&#160;)*";
const PLACEHOLDER = new RegExp(`\\{\\{${SPACE}(${NAME})${SPACE}\\}\\}`, "gu");
const KEY = new RegExp(`^${NAME}$`, "u");

const WORD_PARTS = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;
const WORD_TEXT = /<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g;
const WORD_BREAK = /<\/?w:p[ >]/;
const HTML_TEXT = /(?<=>)([^<]+)(?=<)/g;
// Between two pieces of one placeholder only these may stand: {{<b>na</b>me}}.
const HTML_BREAK = /<(?!\/?(?:a|b|i|u|s|em|strong|span|font|small|mark|sub|sup|wbr)\b)/i;

// Editors split {{name}} over several formatted pieces. Joins the text pieces that belong together,
// writes the value into the first piece and takes the rest of the placeholder out of the others,
// so every tag stays where it was. wrap() rebuilds a changed piece.
function fillPieces(text, piece, breaks, replace, wrap) {
  const groups = [];
  let end = 0;
  for (const m of text.matchAll(piece)) {
    const node = { index: m.index, length: m[0].length, text: m[1] };
    if (!groups.length || breaks.test(text.slice(end, m.index))) groups.push([]);
    groups[groups.length - 1].push(node);
    end = m.index + m[0].length;
  }

  let out = "";
  let last = 0;
  for (const nodes of groups) {
    const joined = nodes.map((n) => n.text).join("");
    const found = joined.includes("{{") ? [...joined.matchAll(PLACEHOLDER)] : [];
    if (!found.length) continue;
    let offset = 0;
    for (const node of nodes) {
      const from = offset;
      const to = offset + node.text.length;
      offset = to;
      const hits = found.filter((m) => m.index < to && m.index + m[0].length > from);
      if (!hits.length) continue;
      let filled = "";
      let at = from;
      for (const m of hits) {
        if (m.index >= from) filled += joined.slice(at, m.index) + replace(m[1]);
        at = Math.min(to, m.index + m[0].length);
      }
      filled += joined.slice(at, to);
      out += text.slice(last, node.index) + wrap(filled);
      last = node.index + node.length;
    }
  }
  return out + text.slice(last);
}

const fillHtml = (html, replace) =>
  fillPieces(html.replace(PLACEHOLDER, (_, key) => replace(key)), HTML_TEXT, HTML_BREAK, replace, (filled) => filled);

// Calls replace(key) for every placeholder in the body, headers, footers and notes; returns the new file.
function fillDocx(buffer, replace) {
  const zip = new PizZip(buffer);
  for (const name of Object.keys(zip.files)) {
    if (!WORD_PARTS.test(name)) continue;
    const xml = zip.files[name].asText();
    const filled = fillPieces(xml, WORD_TEXT, WORD_BREAK, replace, (text) => `<w:t xml:space="preserve">${text}</w:t>`);
    if (filled !== xml) zip.file(name, filled);
  }
  return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
}

// Every placeholder of a template file, once each, in the order they appear.
function findPlaceholders(buffer, templateType) {
  const keys = new Set();
  const collect = (key) => { keys.add(key); return ""; };
  if (templateType === "html") fillHtml(buffer.toString("utf8").replace(/<!--(?!\[if)[\s\S]*?-->/g, ""), collect);
  if (templateType === "docx") fillDocx(buffer, collect);
  return [...keys];
}

// A typed "{" is written as a code, so a value can never turn into a placeholder itself.
const htmlValue = (value) => escapeHtml(value).replace(/\{/g, "&#123;").replace(/\r?\n/g, "<br>");
const docxValue = (value) => escapeXml(value).replace(/\{/g, "&#123;").replace(/\r?\n/g, '</w:t><w:br/><w:t xml:space="preserve">');

module.exports = { KEY, fillHtml, fillDocx, findPlaceholders, htmlValue, docxValue };
