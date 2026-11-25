const nodemailer = require("nodemailer");

let transport = null;

// Email is off until SMTP_HOST is set. SMTP_HOST=json captures messages without sending, for tests.
const isMailEnabled = () => !!process.env.SMTP_HOST;

function getTransport() {
  if (transport) return transport;
  if (process.env.SMTP_HOST === "json") {
    transport = nodemailer.createTransport({ jsonTransport: true });
    return transport;
  }
  const port = Number(process.env.SMTP_PORT) || 587;
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  return transport;
}

// `headers` carries optional threading headers (References / In-Reply-To).
function sendMail({ to, subject, text, headers }) {
  return getTransport().sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text, ...(headers ? { headers } : {}) });
}

module.exports = { isMailEnabled, sendMail };
