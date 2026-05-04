const axios = require("axios");
const {
  monitorUrl: initialMonitorUrl,
  requestTimeoutMs,
  monitorUserAgent,
  monitorStartAt,
  monitorEndAt,
  monitorErrorKeywords,
} = require("./config");
const { run, get } = require("./db");
const { captureEvidence } = require("./evidence");
const { notifyOutage } = require("./alerts");

let currentState = "UNKNOWN";
let activeOutageId = null;
let checkTimer = null;
let startTimer = null;
let endTimer = null;
let monitoredUrl = initialMonitorUrl;
const OUTAGE_STATES = new Set(["DOWN", "ERROR"]);
let monitorWindow = {
  startAt: monitorStartAt,
  endAt: monitorEndAt,
};

function toIsoDateTime(value) {
  if (!value) {
    return null;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function isErrorPageContent(bodyText) {
  if (!bodyText || !Array.isArray(monitorErrorKeywords) || monitorErrorKeywords.length === 0) {
    return false;
  }

  const normalizedBody = bodyText.toLowerCase();
  return monitorErrorKeywords.some((keyword) =>
    normalizedBody.includes(keyword.toLowerCase())
  );
}

function resolveCheckStatus(httpCode, bodyText) {
  if (httpCode !== 200) {
    return {
      status: "DOWN",
      errorMessage: `Respuesta HTTP inesperada: ${httpCode}`,
    };
  }

  if (isErrorPageContent(bodyText)) {
    return {
      status: "ERROR",
      errorMessage: "La pagina responde 200 pero contiene indicadores de error.",
    };
  }

  return {
    status: "UP",
    errorMessage: null,
  };
}

function getFileExtension(filePath) {
  if (!filePath) {
    return "";
  }
  const normalized = `${filePath}`.trim().toLowerCase();
  const dotIndex = normalized.lastIndexOf(".");
  return dotIndex >= 0 ? normalized.slice(dotIndex) : "";
}

function normalizeEvidencePaths(evidence) {
  const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".webp"]);
  const htmlExtensions = new Set([".html", ".htm"]);

  const initialScreenshot = evidence?.screenshotPath || null;
  const initialDom = evidence?.domSnapshotPath || null;

  let screenshotPath = initialScreenshot;
  let domSnapshotPath = initialDom;

  const screenshotExt = getFileExtension(screenshotPath);
  const domExt = getFileExtension(domSnapshotPath);

  if (screenshotPath && !imageExtensions.has(screenshotExt)) {
    if (!domSnapshotPath && htmlExtensions.has(screenshotExt)) {
      domSnapshotPath = screenshotPath;
    }
    screenshotPath = null;
  }

  if (domSnapshotPath && !htmlExtensions.has(domExt)) {
    if (!screenshotPath && imageExtensions.has(domExt)) {
      screenshotPath = domSnapshotPath;
    }
    domSnapshotPath = null;
  }

  return { screenshotPath, domSnapshotPath };
}

function toBodyString(rawBody) {
  if (typeof rawBody === "string") {
    return rawBody;
  }
  if (rawBody == null) {
    return "";
  }
  if (Buffer.isBuffer(rawBody)) {
    return rawBody.toString("utf8");
  }
  if (typeof rawBody === "object") {
    return JSON.stringify(rawBody, null, 2);
  }
  return String(rawBody);
}

function shouldAvoidNavigationCapture(httpCode, bodyText) {
  if ([401, 403, 429].includes(httpCode)) {
    return true;
  }
  return /(acceso restringido|access denied|forbidden|captcha|firewall|security policy|bot)/i.test(
    bodyText
  );
}

async function captureEvidenceSafely(url, reason, options = {}) {
  try {
    return await captureEvidence(url, reason, options);
  } catch (error) {
    console.warn(
      `[monitor] No fue posible capturar evidencia para ${url}: ${error?.message || error}`
    );
    return {
      screenshotPath: null,
      domSnapshotPath: null,
    };
  }
}

async function createManualResultRecord({
  checkedAt,
  httpCode,
  status,
  errorMessage,
  rawBody,
  responseHeaders,
  skipNavigation = false,
}) {
  const evidence = await captureEvidenceSafely(monitoredUrl, errorMessage, {
    rawBody,
    statusCode: httpCode,
    responseHeaders,
    skipNavigation,
    preferNavigation: true,
  });
  const normalizedEvidence = normalizeEvidencePaths(evidence);

  const recoveredAt = status === "UP" ? checkedAt : null;
  const durationSeconds = status === "UP" ? 0 : null;
  const insertResult = await run(
    `INSERT INTO outages (
       url,
       started_at,
       recovered_at,
       duration_seconds,
       error_code,
       error_message,
       screenshot_path,
       dom_snapshot_path
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
    [
      monitoredUrl,
      checkedAt,
      recoveredAt,
      durationSeconds,
      httpCode,
      errorMessage,
      normalizedEvidence.screenshotPath,
      normalizedEvidence.domSnapshotPath,
    ]
  );

  return insertResult.lastID;
}

async function performHealthCheck(options = {}) {
  const { recordManualResult = false } = options;
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();

  try {
    const response = await axios.get(monitoredUrl, {
      timeout: requestTimeoutMs,
      validateStatus: () => true,
      headers: {
        "User-Agent": monitorUserAgent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-CO,es;q=0.9,en;q=0.8",
      },
    });
    const responseTimeMs = Date.now() - startedAt;
    const httpCode = response.status;
    const bodyText = toBodyString(response.data);
    const checkStatus = resolveCheckStatus(httpCode, bodyText);
    const status = checkStatus.status;

    await run(
      `INSERT INTO checks (checked_at, url, status, http_code, response_time_ms, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [checkedAt, monitoredUrl, status, httpCode, responseTimeMs, checkStatus.errorMessage]
    );

    if (OUTAGE_STATES.has(status)) {
      const shouldSkipNavigation = shouldAvoidNavigationCapture(httpCode, bodyText);
      const outageResult = await handleOutage({
        checkedAt,
        httpCode,
        outageState: status,
        errorMessage:
          status === "DOWN"
            ? `Respuesta HTTP inesperada: ${httpCode}`
            : "Se detecto contenido de error con respuesta HTTP 200.",
        rawBody: bodyText,
        responseHeaders: response.headers,
        skipNavigation: shouldSkipNavigation,
      });

      let manualRecordId = null;
      if (recordManualResult) {
        manualRecordId = await createManualResultRecord({
          checkedAt,
          httpCode,
          status,
          errorMessage:
            status === "DOWN"
              ? `Prueba manual con falla HTTP: ${httpCode}`
              : "Prueba manual con error de contenido en respuesta HTTP 200.",
          rawBody: bodyText,
          responseHeaders: response.headers,
          skipNavigation: shouldSkipNavigation,
        });
      }

      return {
        status,
        httpCode,
        outageId: outageResult?.outageId || null,
        manualRecordId,
      };
    }

    await handleRecovery(checkedAt);

    let manualRecordId = null;
    if (recordManualResult) {
      const bodyText = toBodyString(response.data);
      manualRecordId = await createManualResultRecord({
        checkedAt,
        httpCode,
        status: "UP",
        errorMessage: "Prueba manual exitosa",
        rawBody: bodyText,
        responseHeaders: response.headers,
        skipNavigation: false,
      });
    }

    return {
      status: "UP",
      httpCode,
      outageId: null,
      manualRecordId,
    };
  } catch (error) {
    const responseTimeMs = Date.now() - startedAt;
    const httpCode = error?.response?.status || null;
    const responseBody = toBodyString(error?.response?.data);
    const errorMessage =
      error?.code === "ECONNABORTED"
        ? "Timeout de solicitud"
        : error?.message || "Error desconocido";

    await run(
      `INSERT INTO checks (checked_at, url, status, http_code, response_time_ms, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [checkedAt, monitoredUrl, "DOWN", httpCode, responseTimeMs, errorMessage]
    );

    const outageResult = await handleOutage({
      checkedAt,
      httpCode,
      errorMessage,
      rawBody: responseBody,
      responseHeaders: error?.response?.headers || null,
      skipNavigation: shouldAvoidNavigationCapture(httpCode, responseBody),
    });

    let manualRecordId = null;
    if (recordManualResult) {
      const shouldSkip = shouldAvoidNavigationCapture(httpCode, responseBody);
      manualRecordId = await createManualResultRecord({
        checkedAt,
        httpCode,
        status: "DOWN",
        errorMessage: `Prueba manual con error: ${errorMessage}`,
        rawBody: responseBody,
        responseHeaders: error?.response?.headers || null,
        skipNavigation: shouldSkip,
      });
    }

    return {
      status: "DOWN",
      httpCode,
      outageId: outageResult?.outageId || null,
      manualRecordId,
      errorMessage,
    };
  }
}

async function handleOutage({
  checkedAt,
  httpCode,
  outageState = "DOWN",
  errorMessage,
  rawBody = "",
  responseHeaders = null,
  skipNavigation = false,
}) {
  if (currentState === "UP" || currentState === "UNKNOWN" || !activeOutageId) {
    currentState = outageState;
    const evidence = await captureEvidenceSafely(monitoredUrl, errorMessage, {
      rawBody,
      statusCode: httpCode,
      responseHeaders,
      skipNavigation,
    });
    const normalizedEvidence = normalizeEvidencePaths(evidence);

    const insertResult = await run(
      `INSERT INTO outages (
         url,
         started_at,
         error_code,
         error_message,
         screenshot_path,
         dom_snapshot_path
       ) VALUES (?, ?, ?, ?, ?, ?)
       RETURNING id`,
      [
        monitoredUrl,
        checkedAt,
        httpCode,
        errorMessage,
        normalizedEvidence.screenshotPath,
        normalizedEvidence.domSnapshotPath,
      ]
    );

    activeOutageId = insertResult.lastID;

    const outage = await get(`SELECT * FROM outages WHERE id = ?`, [activeOutageId]);
    const notifyResult = await notifyOutage(outage);
    if (notifyResult.sent) {
      await run(`UPDATE outages SET alert_sent_at = ? WHERE id = ?`, [
        new Date().toISOString(),
        activeOutageId,
      ]);
    }

    return { outageId: activeOutageId };
  }

  currentState = outageState;
  if (activeOutageId) {
    await run(
      `UPDATE outages SET error_code = ?, error_message = ? WHERE id = ?`,
      [httpCode, errorMessage, activeOutageId]
    );
  }

  return { outageId: activeOutageId };
}

async function closeActiveOutage(checkedAt) {
  if (!activeOutageId) {
    currentState = "UP";
    return;
  }

  const outage = await get(`SELECT * FROM outages WHERE id = ?`, [activeOutageId]);
  if (!outage) {
    activeOutageId = null;
    currentState = "UP";
    return;
  }

  const durationSeconds = Math.max(
    0,
    Math.round((new Date(checkedAt) - new Date(outage.started_at)) / 1000)
  );

  await run(
    `UPDATE outages
     SET recovered_at = ?, duration_seconds = ?
     WHERE id = ?`,
    [checkedAt, durationSeconds, activeOutageId]
  );

  activeOutageId = null;
  currentState = "UP";
}

async function handleRecovery(checkedAt) {
  if (!OUTAGE_STATES.has(currentState)) {
    currentState = "UP";
    return;
  }

  await closeActiveOutage(checkedAt);
}

function getRuntimeState() {
  return {
    monitoredUrl,
    currentState,
    activeOutageId,
    monitorWindow,
    monitorRunning: Boolean(checkTimer),
    monitorWaitingStart: Boolean(startTimer && !checkTimer),
  };
}

function getMonitoredUrl() {
  return monitoredUrl;
}

async function setMonitoredUrl(nextUrl) {
  const parsedUrl = new URL(nextUrl);
  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new Error("Solo se permiten URLs HTTP/HTTPS.");
  }

  const normalizedUrl = parsedUrl.toString();
  if (normalizedUrl === monitoredUrl) {
    return monitoredUrl;
  }

  if (activeOutageId) {
    await closeActiveOutage(new Date().toISOString());
  }

  monitoredUrl = normalizedUrl;
  currentState = "UNKNOWN";
  return monitoredUrl;
}

function stopMonitor() {
  if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
  }
  if (startTimer) {
    clearTimeout(startTimer);
    startTimer = null;
  }
  if (endTimer) {
    clearTimeout(endTimer);
    endTimer = null;
  }
}

function startMonitor(intervalSeconds, windowOptions = {}) {
  stopMonitor();

  const normalizedStartAt = toIsoDateTime(windowOptions.startAt ?? monitorWindow.startAt);
  const normalizedEndAt = toIsoDateTime(windowOptions.endAt ?? monitorWindow.endAt);
  monitorWindow = {
    startAt: normalizedStartAt,
    endAt: normalizedEndAt,
  };

  if (
    monitorWindow.startAt &&
    monitorWindow.endAt &&
    new Date(monitorWindow.endAt).getTime() <= new Date(monitorWindow.startAt).getTime()
  ) {
    throw new Error("La fecha fin debe ser mayor que la fecha inicio.");
  }

  const now = Date.now();
  const startAtMs = monitorWindow.startAt ? new Date(monitorWindow.startAt).getTime() : now;
  const endAtMs = monitorWindow.endAt ? new Date(monitorWindow.endAt).getTime() : null;

  if (endAtMs !== null && now >= endAtMs) {
    console.warn("[monitor] Ventana de monitoreo finalizada. No se programan chequeos.");
    return;
  }

  const safeInterval = Math.max(10, intervalSeconds);
  const startChecks = () => {
    performHealthCheck().catch((error) => {
      console.error("Error al ejecutar primera verificacion:", error);
    });
    checkTimer = setInterval(() => {
      performHealthCheck().catch((error) => {
        console.error("Error en verificacion programada:", error);
      });
    }, safeInterval * 1000);
  };

  const delayToStartMs = Math.max(0, startAtMs - now);
  if (delayToStartMs > 0) {
    startTimer = setTimeout(() => {
      startTimer = null;
      startChecks();
    }, delayToStartMs);
  } else {
    startChecks();
  }

  if (endAtMs !== null) {
    const delayToEndMs = Math.max(0, endAtMs - now);
    endTimer = setTimeout(() => {
      if (checkTimer) {
        clearInterval(checkTimer);
        checkTimer = null;
      }
      if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      endTimer = null;
      console.log("[monitor] Ventana de monitoreo finalizada automaticamente.");
    }, delayToEndMs);
  }
}

module.exports = {
  performHealthCheck,
  startMonitor,
  getRuntimeState,
  getMonitoredUrl,
  setMonitoredUrl,
};
