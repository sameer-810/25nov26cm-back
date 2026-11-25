// Quotes a CSV cell, and stops spreadsheets treating user text as a formula.
function csvCell(value) {
  const text = value === undefined || value === null ? "" : value instanceof Date ? value.toISOString() : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

const sendCsv = (res, filename, rows) => {
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(rows.map((row) => row.map(csvCell).join(",")).join("\r\n"));
};

module.exports = { sendCsv };
