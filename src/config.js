const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");

dotenv.config();

const projectRoot = path.resolve(__dirname, "..");
const dataDir = path.resolve(projectRoot, process.env.DATA_DIR || "data");
const evidenceDir = path.resolve(
  projectRoot,
  process.env.EVIDENCE_DIR || "evidences"
);

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const parseNumber = (value, fallback) => {
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) ? num : fallback;
};

const parseBoolean = (value, fallback) => {
  if (typeof value !== "string") {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "off"].includes(normalized)) {
    return false;
  }
  return fallback;
};

const parseDateTime = (value) => {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const date = new Date(value.trim());
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const parseKeywords = (value) => {
  if (typeof value !== "string" || !value.trim()) {
    return [];
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
};

module.exports = {
  projectRoot,
  dataDir,
  evidenceDir,
  databaseUrl: process.env.DATABASE_URL || "",
  pgHost: process.env.PGHOST || "localhost",
  pgPort: parseNumber(process.env.PGPORT, 5432),
  pgUser: process.env.PGUSER || "postgres",
  pgPassword: process.env.PGPASSWORD || "",
  pgDatabase: process.env.PGDATABASE || "monitor",
  pgSsl: parseBoolean(process.env.PGSSL, false),
  pgRejectUnauthorized: parseBoolean(process.env.PGSSL_REJECT_UNAUTHORIZED, true),
  monitorUrl: process.env.MONITOR_URL || "https://example.com",
  checkIntervalSeconds: parseNumber(process.env.CHECK_INTERVAL_SECONDS, 60),
  requestTimeoutMs: parseNumber(process.env.REQUEST_TIMEOUT_MS, 10000),
  monitorUserAgent:
    process.env.MONITOR_USER_AGENT ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 AvailabilityMonitor/1.0",
  monitorStartAt: parseDateTime(process.env.MONITOR_START_AT),
  monitorEndAt: parseDateTime(process.env.MONITOR_END_AT),
  monitorErrorKeywords: parseKeywords(process.env.MONITOR_ERROR_KEYWORDS),
  captureBrowserEvidence: parseBoolean(process.env.CAPTURE_BROWSER_EVIDENCE, true),
  dashboardPort: parseNumber(process.env.PORT, 0) || parseNumber(process.env.DASHBOARD_PORT, 3000),
  timezone: process.env.TIMEZONE || "America/Bogota",
  webhookUrl: process.env.ALERT_WEBHOOK_URL || "",
  emailFrom: process.env.ALERT_EMAIL_FROM || "",
  emailTo: process.env.ALERT_EMAIL_TO || "",
  smtpHost: process.env.SMTP_HOST || "",
  smtpPort: parseNumber(process.env.SMTP_PORT, 587),
  smtpUser: process.env.SMTP_USER || "",
  smtpPass: process.env.SMTP_PASS || "",
  smtpSecure: process.env.SMTP_SECURE === "true",
};
