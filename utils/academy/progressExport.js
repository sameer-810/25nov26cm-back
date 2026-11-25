const ExcelJS = require("exceljs");

const person = (p) => (p ? `${p.firstName || ""} ${p.lastName || ""}`.trim() : "");

// rows: [{ student, courses, topics, attendance }] from studentProgress(). Two sheets:
// a summary per student and course, and every topic with its lecture and completion dates.
function progressWorkbook(rows, { title, from, to }) {
  const wb = new ExcelJS.Workbook();
  const period = from || to ? `${from || "start"} to ${to || "today"}` : "All dates";

  const summary = wb.addWorksheet("Summary");
  summary.addRow([`Student progress — ${title}`]).font = { bold: true, size: 14 };
  summary.addRow([`Period: ${period}`]);
  summary.addRow([]);
  const head = summary.addRow(["Student", "Student ID", "Course", "Batch", "Total portion", "Completed", "Pending (missed)", "Not yet taught", "Progress %", "Lectures attended", "Lectures missed", "Make-ups"]);
  head.font = { bold: true };
  for (const r of rows) {
    if (!r.courses.length) summary.addRow([person(r.student), r.student.userId || "", "No batch"]);
    for (const c of r.courses) {
      summary.addRow([person(r.student), r.student.userId || "", c.course, c.batchName, c.totalPortion, c.completed, c.pending, c.notYetTaught, c.progress, c.lecturesAttended, c.lecturesMissed, c.makeups]);
    }
  }
  summary.columns.forEach((col) => { col.width = 16; });

  const detail = wb.addWorksheet("Topics");
  detail.addRow(["Student", "Student ID", "Subject", "Topic", "Original lecture date", "Lecturer", "Status", "Actual completion date", "Completed by"]).font = { bold: true };
  for (const r of rows) {
    for (const t of r.topics) {
      detail.addRow([
        person(r.student), r.student.userId || "", t.subject || "", t.topicTitle, t.originalDate, person(t.lecturerId),
        t.status === "completed" ? "Completed" : "Pending", t.completedDate || "Not completed",
        { lecture: "Lecture", makeup: "Make-up lecture", manual: "Teacher, by hand" }[t.completedVia] || "",
      ]);
    }
  }
  detail.columns.forEach((col) => { col.width = 20; });
  return wb;
}

module.exports = { progressWorkbook };
