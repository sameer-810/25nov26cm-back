const ExcelJS = require("exceljs");
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  WidthType, AlignmentType, HeadingLevel, BorderStyle, ShadingType,
} = require("docx");
const { getStudentDetail, getStudentPerformance } = require("./performance");

const periodLabels = {
  daily: "Today",
  weekly: "Last 7 Days",
  monthly: "Last 30 Days",
  yearly: "Last Year",
  all: "All Time",
};

const gradeOf = (p) => (p >= 80 ? "Excellent" : p >= 60 ? "Good" : p >= 40 ? "Average" : "Needs Improvement");
const safeName = (name) => String(name || "report").replace(/\s+/g, "_");

function summarize(attempts) {
  const submitted = attempts.filter((a) => a.submittedAt);
  const totalScore = submitted.reduce((s, a) => s + (a.score || 0), 0);
  const totalMarks = submitted.reduce((s, a) => s + (a.totalMarks || 0), 0);
  const avgPct = totalMarks > 0 ? Math.round((totalScore / totalMarks) * 100) : 0;
  return { submitted, totalScore, totalMarks, avgPct };
}

function addRows(sheet, rows, widths) {
  rows.forEach((r) => sheet.addRow(r));
  if (widths) sheet.columns = widths.map((wch) => ({ width: wch }));
}

async function generateStudentExcelReport(user, studentId, period) {
  const detail = await getStudentDetail(user, studentId, period);
  if (!detail.student) return null;
  const { student, attempts } = detail;
  const { submitted, totalScore, totalMarks, avgPct } = summarize(attempts);

  const wb = new ExcelJS.Workbook();

  addRows(wb.addWorksheet("Summary"), [
    ["Student Performance Report"],
    [],
    ["Student Name", student.name],
    ["Email", student.email],
    ["Period", periodLabels[period] || period],
    ["Report Generated", new Date().toLocaleString()],
    [],
    ["Performance Summary"],
    ["Total Exams Attempted", submitted.length],
    ["Total Marks Scored", totalScore],
    ["Total Possible Marks", totalMarks],
    ["Overall Percentage", `${avgPct}%`],
    ["Grade", gradeOf(avgPct)],
  ], [25, 40]);

  const testRows = [["Test Title", "Date", "Score", "Total Marks", "Percentage", "Status"]];
  const chartRows = [["Performance Chart Data"], [], ["Test", "Score", "Total Marks", "Percentage"]];
  for (const a of submitted) {
    const p = a.totalMarks > 0 ? Math.round(((a.score || 0) / a.totalMarks) * 100) : 0;
    testRows.push([a.testTitle || "Unknown", new Date(a.submittedAt).toLocaleDateString(), a.score || 0, a.totalMarks || 0, `${p}%`, gradeOf(p)]);
    chartRows.push([a.testTitle || "Unknown", a.score || 0, a.totalMarks || 0, p]);
  }
  chartRows.push([], ["Open this sheet in Excel and select the data to create charts"]);
  addRows(wb.addWorksheet("Test Details"), testRows, [30, 15, 10, 12, 12, 18]);
  addRows(wb.addWorksheet("Chart Data"), chartRows, [30, 10, 12, 12]);

  return {
    buffer: Buffer.from(await wb.xlsx.writeBuffer()),
    filename: `${safeName(student.name)}_Report_${period}.xlsx`,
  };
}

async function generateAllStudentsExcelReport(user, period) {
  const students = await getStudentPerformance(user, period);
  const wb = new ExcelJS.Workbook();

  const rows = [
    ["All Students Performance Report"],
    ["Period", periodLabels[period] || period],
    ["Generated", new Date().toLocaleString()],
    ["Total Students", students.length],
    [],
    ["Student Name", "Email", "Tests Assigned", "Exams Attempted", "Submitted", "Total Score", "Total Marks", "Avg %", "Grade"],
  ];
  const chartRows = [["Chart Data"], [], ["Student", "Avg Score %", "Total Attempts", "Total Score", "Total Marks"]];
  for (const s of students) {
    rows.push([s.studentName, s.studentEmail, s.totalAssigned, s.totalAttempts, s.submitted, s.totalScore, s.totalMarks, `${Math.round(s.avgScore)}%`, gradeOf(s.avgScore)]);
    chartRows.push([s.studentName, Math.round(s.avgScore), s.totalAttempts, s.totalScore, s.totalMarks]);
  }
  addRows(wb.addWorksheet("Students Report"), rows, [25, 30, 14, 16, 12, 12, 12, 10, 18]);
  addRows(wb.addWorksheet("Chart Data"), chartRows, [25, 12, 14, 12, 12]);

  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), filename: `All_Students_Report_${period}.xlsx` };
}

async function generateStudentWordReport(user, studentId, period) {
  const detail = await getStudentDetail(user, studentId, period);
  if (!detail.student) return null;
  const { student, attempts } = detail;
  const { submitted, totalScore, totalMarks, avgPct } = summarize(attempts);

  const noBorder = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
  const lineBorder = { style: BorderStyle.SINGLE, size: 1, color: "CCCCCC" };
  const borders = (b) => ({ top: b, bottom: b, left: b, right: b });

  const infoRow = (label, value) =>
    new TableRow({
      children: [
        new TableCell({ borders: borders(noBorder), width: { size: 3000, type: WidthType.DXA }, children: [new Paragraph({ children: [new TextRun({ text: label, bold: true, size: 22 })] })] }),
        new TableCell({ borders: borders(noBorder), width: { size: 6000, type: WidthType.DXA }, children: [new Paragraph({ children: [new TextRun({ text: value, size: 22 })] })] }),
      ],
    });
  const headerCell = (text) =>
    new TableCell({
      borders: borders(lineBorder),
      shading: { type: ShadingType.SOLID, color: "1F4E79", fill: "1F4E79" },
      children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text, bold: true, size: 20, color: "FFFFFF" })] })],
    });
  const dataCell = (text, center = false) =>
    new TableCell({
      borders: borders(lineBorder),
      children: [new Paragraph({ alignment: center ? AlignmentType.CENTER : AlignmentType.LEFT, children: [new TextRun({ text, size: 20 })] })],
    });
  const heading = (text) => new Paragraph({ heading: HeadingLevel.HEADING_2, spacing: { before: 400, after: 200 }, children: [new TextRun({ text, bold: true })] });

  const testRows = [new TableRow({ children: ["Test", "Date", "Score", "Total", "%", "Grade"].map(headerCell) })];
  const bars = [heading("Performance Visualization")];
  for (const a of submitted) {
    const p = a.totalMarks > 0 ? Math.round(((a.score || 0) / a.totalMarks) * 100) : 0;
    testRows.push(new TableRow({ children: [
      dataCell(a.testTitle || "Unknown"),
      dataCell(new Date(a.submittedAt).toLocaleDateString(), true),
      dataCell(String(a.score || 0), true),
      dataCell(String(a.totalMarks || 0), true),
      dataCell(`${p}%`, true),
      dataCell(gradeOf(p), true),
    ] }));
    const barColor = p >= 80 ? "2E7D32" : p >= 60 ? "F9A825" : p >= 40 ? "EF6C00" : "C62828";
    bars.push(new Paragraph({ spacing: { before: 100, after: 50 }, children: [
      new TextRun({ text: `${(a.testTitle || "Unknown").substring(0, 20).padEnd(20)}  `, size: 18, font: "Courier New" }),
      new TextRun({ text: "█".repeat(Math.max(1, Math.round(p / 2))), size: 18, color: barColor, font: "Courier New" }),
      new TextRun({ text: ` ${p}%`, size: 18, bold: true, font: "Courier New" }),
    ] }));
  }

  const doc = new Document({
    sections: [{
      properties: {},
      children: [
        new Paragraph({ heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER, spacing: { after: 100 }, children: [new TextRun({ text: "Student Performance Report", bold: true, size: 36 })] }),
        new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 300 }, children: [new TextRun({ text: `Period: ${periodLabels[period] || period}  |  Generated: ${new Date().toLocaleDateString()}`, size: 20, color: "666666" })] }),
        heading("Student Information"),
        new Table({ width: { size: 9000, type: WidthType.DXA }, rows: [infoRow("Name:", student.name), infoRow("Email:", student.email)] }),
        heading("Performance Summary"),
        new Table({ width: { size: 9000, type: WidthType.DXA }, rows: [
          infoRow("Total Exams Attempted:", String(submitted.length)),
          infoRow("Total Marks Scored:", String(totalScore)),
          infoRow("Total Possible Marks:", String(totalMarks)),
          infoRow("Overall Percentage:", `${avgPct}%`),
          infoRow("Grade:", gradeOf(avgPct)),
        ] }),
        heading("Test-wise Breakdown"),
        new Table({ width: { size: 9000, type: WidthType.DXA }, rows: testRows }),
        ...bars,
      ],
    }],
  });

  return { buffer: await Packer.toBuffer(doc), filename: `${safeName(student.name)}_Report_${period}.docx` };
}

module.exports = { generateStudentExcelReport, generateAllStudentsExcelReport, generateStudentWordReport };
