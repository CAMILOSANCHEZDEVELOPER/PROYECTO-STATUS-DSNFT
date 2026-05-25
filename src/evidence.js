const path = require("path");
const fs = require("fs/promises");
const puppeteer = require("puppeteer");
const {
  evidenceDir,
  requestTimeoutMs,
  monitorUserAgent,
  captureBrowserEvidence,
} = require("./config");

const LAUNCH_OPTIONS = {
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  ...(process.env.PUPPETEER_EXECUTABLE_PATH
    ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH }
    : {}),
};

const MIN_SCREENSHOT_BYTES = 8 * 1024;
const BROWSER_CLOSE_RETRY_DELAYS_MS = [150, 350, 700];
const DEFAULT_PROTOCOL_TIMEOUT_MS = Math.max(30000, requestTimeoutMs * 2);

function buildBaseName(url) {
  const safeUrl = url
    .replace(/^https?:\/\//, "")
    .replace(/[^\w.-]/g, "_")
    .slice(0, 80);
  return `${new Date().toISOString().replace(/[:.]/g, "-")}_${safeUrl}`;
}

function escapeHtml(value) {
  return `${value || ""}`
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildEvidenceReportHtml({
  url,
  reason,
  statusCode,
  responseHeaders,
  bodyPreview,
  title = "Evidencia de monitorizacion",
}) {
  const headersText = responseHeaders
    ? JSON.stringify(responseHeaders, null, 2)
    : "Sin headers capturados.";

  return [
    "<html><head><meta charset='utf-8' />",
    "<style>",
    "body { font-family: Arial, sans-serif; margin: 0; padding: 0; background: #f5f7fb; color: #1f2937; }",
    ".wrap { padding: 20px; }",
    ".card { background: #fff; border-radius: 10px; border: 1px solid #d8dee9; padding: 16px; margin-bottom: 14px; }",
    "h1 { margin: 0 0 10px; font-size: 22px; }",
    "h2 { margin: 0 0 8px; font-size: 16px; }",
    "p { margin: 4px 0; }",
    "pre { white-space: pre-wrap; word-break: break-word; background: #f1f5f9; padding: 10px; border-radius: 8px; border: 1px solid #e2e8f0; }",
    "</style></head><body><div class='wrap'>",
    "<div class='card'>",
    `<h1>${escapeHtml(title)}</h1>`,
    `<p><strong>URL:</strong> ${escapeHtml(url)}</p>`,
    `<p><strong>Estado HTTP:</strong> ${escapeHtml(statusCode ?? "N/A")}</p>`,
    `<p><strong>Motivo:</strong> ${escapeHtml(reason)}</p>`,
    `<p><strong>Timestamp:</strong> ${new Date().toISOString()}</p>`,
    "</div>",
    "<div class='card'><h2>Headers</h2>",
    `<pre>${escapeHtml(headersText)}</pre></div>`,
    "<div class='card'><h2>Contenido capturado</h2>",
    `<pre>${escapeHtml(bodyPreview || "Sin contenido de respuesta")}</pre></div>`,
    "</div></body></html>",
  ].join("");
}

async function capturePageScreenshot(page, screenshotPath) {
  await page.screenshot({
    path: screenshotPath,
    fullPage: false,
    captureBeyondViewport: false,
    type: "png",
  });
}

function shouldIgnoreBrowserCloseError(error) {
  return (
    error &&
    error.code === "EBUSY" &&
    error.syscall === "unlink" &&
    `${error.path || ""}`.includes("puppeteer_dev_chrome_profile")
  );
}

async function closeBrowserSafely(browser) {
  if (!browser) {
    return;
  }

  let lastError = null;
  for (const delayMs of [0, ...BROWSER_CLOSE_RETRY_DELAYS_MS]) {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      await browser.close();
      return;
    } catch (error) {
      lastError = error;
      if (!shouldIgnoreBrowserCloseError(error)) {
        throw error;
      }
    }
  }

  // On Windows the temp profile cleanup can stay locked briefly by Chrome internals.
  if (shouldIgnoreBrowserCloseError(lastError)) {
    console.warn(
      `[monitor] No se pudo limpiar perfil temporal de Puppeteer (${lastError.code}). Continuando sin interrumpir el monitoreo.`
    );
    return;
  }

  throw lastError;
}

async function screenshotLooksValid(screenshotPath) {
  try {
    const info = await fs.stat(screenshotPath);
    return info.size >= MIN_SCREENSHOT_BYTES;
  } catch {
    return false;
  }
}

async function renderHtmlToScreenshot(htmlContent, screenshotPath) {
  const browser = await puppeteer.launch({
    ...LAUNCH_OPTIONS,
    protocolTimeout: DEFAULT_PROTOCOL_TIMEOUT_MS,
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 768 });
    await page.setContent(htmlContent, { waitUntil: "domcontentloaded" });
    await capturePageScreenshot(page, screenshotPath);
  } finally {
    await closeBrowserSafely(browser);
  }
}

async function captureEvidence(url, reason, options = {}) {
  const {
    rawBody = "",
    statusCode = null,
    responseHeaders = null,
    skipNavigation = false,
    preferNavigation = false,
  } = options;
  const baseName = buildBaseName(url);
  const screenshotPath = captureBrowserEvidence
    ? path.join(evidenceDir, `${baseName}.png`)
    : null;
  const domSnapshotPath = path.join(evidenceDir, `${baseName}.html`);

  let htmlSnapshot = "";

  const rawBodyString =
    typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody, null, 2);
  const bodyLooksLikeHtml = /^\s*<!doctype html|^\s*<html[\s>]/i.test(rawBodyString);

  let screenshotAlreadyTaken = false;
  let fallbackReportHtml = "";

  if (preferNavigation && !skipNavigation) {
    const browser = await puppeteer.launch({
      ...LAUNCH_OPTIONS,
      protocolTimeout: DEFAULT_PROTOCOL_TIMEOUT_MS,
    });
    const page = await browser.newPage();
    await page.setUserAgent(monitorUserAgent);
    await page.setViewport({ width: 1366, height: 768 });

    try {
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: requestTimeoutMs,
      });
      htmlSnapshot = await page.content();
      if (screenshotPath) {
        await capturePageScreenshot(page, screenshotPath);
        screenshotAlreadyTaken = true;
      }
      fallbackReportHtml = buildEvidenceReportHtml({
        url,
        reason,
        statusCode,
        responseHeaders,
        bodyPreview: rawBodyString.slice(0, 6000),
        title: "Respuesta capturada desde navegador",
      });
    } catch (error) {
      const errorMessage = error?.message || "Error desconocido durante captura";
      htmlSnapshot = buildEvidenceReportHtml({
        url,
        reason: `${reason} | ${errorMessage}`,
        statusCode,
        responseHeaders,
        bodyPreview: rawBodyString,
        title: "Falla detectada por monitor",
      });
      fallbackReportHtml = htmlSnapshot;
      try {
        await page.setContent(htmlSnapshot, { waitUntil: "domcontentloaded" });
        if (screenshotPath) {
          await capturePageScreenshot(page, screenshotPath);
          screenshotAlreadyTaken = true;
        }
      } catch (fallbackError) {
        console.warn(
          `[monitor] Fallo la captura fallback en navegador: ${fallbackError?.message || fallbackError}`
        );
      }
    } finally {
      await closeBrowserSafely(browser);
    }
  } else if (rawBodyString) {
    if (bodyLooksLikeHtml) {
      htmlSnapshot = rawBodyString;
      fallbackReportHtml = buildEvidenceReportHtml({
        url,
        reason,
        statusCode,
        responseHeaders,
        bodyPreview: rawBodyString.slice(0, 6000),
        title: "Respuesta HTML capturada",
      });
    } else {
      htmlSnapshot = buildEvidenceReportHtml({
        url,
        reason,
        statusCode,
        responseHeaders,
        bodyPreview: rawBodyString,
        title: "Respuesta no-HTML capturada",
      });
      fallbackReportHtml = htmlSnapshot;
    }
  } else if (!skipNavigation) {
    const browser = await puppeteer.launch({
      ...LAUNCH_OPTIONS,
      protocolTimeout: DEFAULT_PROTOCOL_TIMEOUT_MS,
    });
    const page = await browser.newPage();
    await page.setUserAgent(monitorUserAgent);
    await page.setViewport({ width: 1366, height: 768 });

    try {
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: requestTimeoutMs,
      });
      htmlSnapshot = await page.content();
      if (screenshotPath) {
        await capturePageScreenshot(page, screenshotPath);
        screenshotAlreadyTaken = true;
      }
    } catch (error) {
      const errorMessage = error?.message || "Error desconocido durante captura";
      htmlSnapshot = buildEvidenceReportHtml({
        url,
        reason: `${reason} | ${errorMessage}`,
        statusCode,
        responseHeaders,
        bodyPreview: rawBodyString,
        title: "Falla detectada por monitor",
      });
      fallbackReportHtml = htmlSnapshot;
      try {
        await page.setContent(htmlSnapshot, { waitUntil: "domcontentloaded" });
        if (screenshotPath) {
          await capturePageScreenshot(page, screenshotPath);
          screenshotAlreadyTaken = true;
        }
      } catch (fallbackError) {
        console.warn(
          `[monitor] Fallo la captura fallback en navegador: ${fallbackError?.message || fallbackError}`
        );
      }
    } finally {
      await closeBrowserSafely(browser);
    }
  } else {
    htmlSnapshot = buildEvidenceReportHtml({
      url,
      reason: `${reason} | Se evito una segunda navegacion automatica para reducir bloqueos por politicas de seguridad.`,
      statusCode,
      responseHeaders,
      bodyPreview: rawBodyString,
      title: "Falla detectada por monitor",
    });
    fallbackReportHtml = htmlSnapshot;
  }

  if (captureBrowserEvidence && screenshotPath && htmlSnapshot && !screenshotAlreadyTaken) {
    try {
      await renderHtmlToScreenshot(
        bodyLooksLikeHtml && fallbackReportHtml ? fallbackReportHtml : htmlSnapshot,
        screenshotPath
      );
      screenshotAlreadyTaken = true;
    } catch (error) {
      console.warn(
        `[monitor] No fue posible renderizar screenshot desde HTML: ${error?.message || error}`
      );
    }
  }

  if (captureBrowserEvidence && screenshotPath && screenshotAlreadyTaken) {
    const validScreenshot = await screenshotLooksValid(screenshotPath);
    if (!validScreenshot) {
      const reportHtml =
        fallbackReportHtml ||
        buildEvidenceReportHtml({
          url,
          reason,
          statusCode,
          responseHeaders,
          bodyPreview: rawBodyString,
          title: "Evidencia regenerada",
        });
      try {
        await renderHtmlToScreenshot(reportHtml, screenshotPath);
      } catch (error) {
        console.warn(
          `[monitor] No fue posible regenerar screenshot: ${error?.message || error}`
        );
      }
    }
  }

  await fs.writeFile(domSnapshotPath, htmlSnapshot, "utf8");

  return { screenshotPath, domSnapshotPath };
}

module.exports = {
  captureEvidence,
};
