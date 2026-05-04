const nodemailer = require("nodemailer");
const {
  webhookUrl,
  emailFrom,
  emailTo,
  smtpHost,
  smtpPort,
  smtpUser,
  smtpPass,
  smtpSecure,
} = require("./config");

const transporter =
  smtpHost && smtpUser && smtpPass
    ? nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      })
    : null;

function buildMessage(outage) {
  return [
    "Alerta de disponibilidad: servicio caido",
    `URL: ${outage.url}`,
    `Inicio: ${outage.started_at}`,
    `Codigo error: ${outage.error_code || "N/A"}`,
    `Detalle: ${outage.error_message || "Sin detalle"}`,
    `Pantallazo: ${outage.screenshot_path || "Sin captura"}`,
    `DOM snapshot: ${outage.dom_snapshot_path || "Sin snapshot"}`,
  ].join("\n");
}

async function sendWebhookAlert(message) {
  if (!webhookUrl) {
    return false;
  }

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: message }),
  });
  return response.ok;
}

async function sendEmailAlert(message) {
  if (!transporter || !emailFrom || !emailTo) {
    return false;
  }

  await transporter.sendMail({
    from: emailFrom,
    to: emailTo,
    subject: "Alerta preventiva - Servicio caido",
    text: message,
  });
  return true;
}

async function notifyOutage(outage) {
  const message = buildMessage(outage);
  const results = await Promise.allSettled([
    sendWebhookAlert(message),
    sendEmailAlert(message),
  ]);

  const sent = results.some(
    (result) => result.status === "fulfilled" && result.value === true
  );

  return { sent, message };
}

module.exports = {
  notifyOutage,
};
