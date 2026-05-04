const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const { all, get, run } = require("./db");
const { evidenceDir, checkIntervalSeconds } = require("./config");
const {
  getRuntimeState,
  setMonitoredUrl,
  performHealthCheck,
  startMonitor,
} = require("./monitor");

function createDashboardApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.use("/evidences", express.static(path.resolve(__dirname, "..", "evidences")));

  app.get("/api/status", async (req, res) => {
    const runtime = getRuntimeState();
    const latestCheck = await get(
      "SELECT * FROM checks ORDER BY checked_at DESC LIMIT 1"
    );

    res.json({
      monitoredUrl: runtime.monitoredUrl,
      runtimeState: runtime.currentState,
      activeOutageId: runtime.activeOutageId,
      monitorWindow: runtime.monitorWindow,
      monitorRunning: runtime.monitorRunning,
      monitorWaitingStart: runtime.monitorWaitingStart,
      latestCheck,
    });
  });

  app.get("/api/outages", async (req, res) => {
    const outages = await all(
      `SELECT
         o.*,
         (
           SELECT c.response_time_ms
           FROM checks c
           WHERE c.checked_at = o.started_at
             AND c.url = o.url
           ORDER BY c.id DESC
           LIMIT 1
         ) AS test_duration_ms
       FROM outages o
       ORDER BY o.started_at DESC
       LIMIT 200`
    );
    res.json(outages);
  });

  app.delete("/api/outages/:id", async (req, res) => {
    const outageId = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(outageId) || outageId <= 0) {
      res.status(400).json({ error: "ID de incidente invalido." });
      return;
    }

    const runtime = getRuntimeState();
    if (runtime.activeOutageId === outageId) {
      res.status(409).json({
        error: "No se puede borrar un incidente que aun esta activo.",
      });
      return;
    }

    const outage = await get("SELECT * FROM outages WHERE id = ?", [outageId]);
    if (!outage) {
      res.status(404).json({ error: "Incidente no encontrado." });
      return;
    }

    const removeEvidenceFile = async (filePath) => {
      if (!filePath) return;
      const fileName = path.basename(filePath);
      const resolvedPath = path.resolve(evidenceDir, fileName);
      try {
        await fs.unlink(resolvedPath);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
    };

    await removeEvidenceFile(outage.screenshot_path);
    await removeEvidenceFile(outage.dom_snapshot_path);
    await run("DELETE FROM outages WHERE id = ?", [outageId]);

    res.json({ deletedId: outageId });
  });

  app.post("/api/monitor-url", async (req, res) => {
    const nextUrl = `${req.body?.url || ""}`.trim();
    if (!nextUrl) {
      res.status(400).json({ error: "Debes enviar una URL valida." });
      return;
    }

    try {
      const updatedUrl = await setMonitoredUrl(nextUrl);
      const checkResult = await performHealthCheck({ recordManualResult: true });
      res.json({ monitoredUrl: updatedUrl, checkResult });
    } catch (error) {
      res.status(400).json({
        error: error?.message || "No fue posible actualizar la URL monitoreada.",
      });
    }
  });

  app.post("/api/monitor-schedule", async (req, res) => {
    const startAt = req.body?.startAt || null;
    const endAt = req.body?.endAt || null;

    try {
      startMonitor(checkIntervalSeconds, { startAt, endAt });
      const runtime = getRuntimeState();
      res.json({
        monitorWindow: runtime.monitorWindow,
        monitorRunning: runtime.monitorRunning,
        monitorWaitingStart: runtime.monitorWaitingStart,
      });
    } catch (error) {
      res.status(400).json({
        error: error?.message || "No fue posible actualizar la tarea programada.",
      });
    }
  });

  app.get("/", (req, res) => {
    res.type("html").send(`
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Health Check Dashboard</title>
    <style>
      body { font-family: Arial, sans-serif; margin: 24px; }
      .pill { display: inline-block; padding: 6px 12px; border-radius: 12px; color: #fff; }
      .up { background: #198754; } .down { background: #dc3545; } .error { background: #d97706; } .unknown { background: #6c757d; }
      form { margin: 16px 0 20px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      input[type="url"] { min-width: 360px; max-width: 100%; padding: 8px; }
      input[type="datetime-local"] { padding: 8px; }
      button { padding: 8px 14px; cursor: pointer; }
      button:disabled { opacity: 0.7; cursor: not-allowed; }
      #url-feedback { margin: 6px 0 0; color: #333; font-size: 13px; }
      #schedule-form { margin: 6px 0 20px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      #schedule-feedback { margin: 6px 0 0; color: #333; font-size: 13px; }
      #test-progress-wrap { margin: 8px 0 12px; max-width: 520px; display: none; }
      #test-progress-track { width: 100%; height: 12px; border-radius: 999px; background: #e8ecef; overflow: hidden; }
      #test-progress-bar { width: 0%; height: 100%; background: linear-gradient(90deg, #2f855a, #48bb78); transition: width 180ms linear, background-color 220ms ease; }
      #test-progress-wrap.error #test-progress-bar { background: linear-gradient(90deg, #b02a37, #dc3545); }
      #test-progress-text { margin-top: 6px; font-size: 12px; color: #2d3748; }
      table { width: 100%; border-collapse: collapse; margin-top: 16px; }
      th, td { border: 1px solid #ccc; padding: 8px; text-align: left; font-size: 14px; }
      th { background: #f7f7f7; }
      tr.selected-row { background: #eef6ff; }
      #outage-actions { margin-top: 10px; display: flex; gap: 8px; align-items: center; }
      #outage-feedback { margin-top: 6px; color: #333; font-size: 13px; }
    </style>
  </head>
  <body>
    <h1>Monitor de Disponibilidad</h1>
    <p>URL monitoreada: <code id="url">-</code></p>
    <p>Estado actual: <span id="state" class="pill unknown">UNKNOWN</span></p>
    <p>Ultima verificacion: <span id="last-check">-</span></p>
    <p>Ventana automatica: <span id="monitor-window">Siempre activo</span></p>
    <form id="url-form">
      <label for="monitor-url">Sitio a probar:</label>
      <input id="monitor-url" name="url" type="url" placeholder="https://tu-sitio.com" required />
      <button id="run-test-btn" type="submit">Actualizar y probar</button>
    </form>
    <form id="schedule-form">
      <label for="monitor-start-at">Inicio:</label>
      <input id="monitor-start-at" name="startAt" type="datetime-local" />
      <label for="monitor-end-at">Fin:</label>
      <input id="monitor-end-at" name="endAt" type="datetime-local" />
      <button id="save-schedule-btn" type="submit">Guardar tarea programada</button>
    </form>
    <p id="schedule-feedback"></p>
    <div id="test-progress-wrap">
      <div id="test-progress-track">
        <div id="test-progress-bar"></div>
      </div>
      <div id="test-progress-text">Preparando prueba...</div>
    </div>
    <p id="url-feedback"></p>

    <h2>Historial de Caidas</h2>
    <div id="outage-actions">
      <button id="delete-outage-btn" type="button">Borrar registro seleccionado</button>
      <span id="selected-outage-label">Ninguno seleccionado</span>
    </div>
    <p id="outage-feedback"></p>
    <table>
      <thead>
        <tr>
          <th>Seleccionar</th>
          <th>Fecha y hora de ejecucion</th>
          <th>Hora de recuperacion</th>
          <th>Duracion de prueba</th>
          <th>Error</th>
          <th>Evidencia</th>
        </tr>
      </thead>
      <tbody id="outages-body"></tbody>
    </table>

    <script>
      let selectedOutageId = null;
      let isEditingMonitorUrl = false;
      let isEditingScheduleWindow = false;
      let lastSyncedMonitorUrl = '';
      let progressTimer = null;
      let progressValue = 0;

      function setProgressState(state, message) {
        const wrap = document.getElementById('test-progress-wrap');
        const bar = document.getElementById('test-progress-bar');
        const text = document.getElementById('test-progress-text');
        wrap.classList.remove('error');
        if (state === 'running') {
          wrap.style.display = 'block';
          bar.style.width = '10%';
          text.textContent = message || 'Ejecutando prueba...';
          progressValue = 10;
          if (progressTimer) {
            clearInterval(progressTimer);
          }
          progressTimer = setInterval(function() {
            progressValue = Math.min(88, progressValue + 6);
            bar.style.width = progressValue + '%';
          }, 240);
          return;
        }

        if (progressTimer) {
          clearInterval(progressTimer);
          progressTimer = null;
        }
        bar.style.width = '100%';
        if (state === 'error') {
          wrap.classList.add('error');
        }
        text.textContent = message || (state === 'success' ? 'Prueba completada.' : 'La prueba no pudo completarse.');
      }

      function evidenceFileName(filePath) {
        return (filePath || '').split(/[\\\\/]/).pop();
      }

      function formatDateOnly(isoValue) {
        if (!isoValue) return '-';
        const date = new Date(isoValue);
        if (Number.isNaN(date.getTime())) return isoValue;
        return new Intl.DateTimeFormat('es-CO', {
          weekday: 'long',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(date);
      }

      function formatTimeOnly(isoValue) {
        if (!isoValue) return '-';
        const date = new Date(isoValue);
        if (Number.isNaN(date.getTime())) return isoValue;
        return new Intl.DateTimeFormat('es-CO', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }).format(date);
      }

      function formatTestDuration(msValue) {
        const asNumber = Number(msValue);
        if (!Number.isFinite(asNumber) || asNumber < 0) return '-';
        if (asNumber < 1000) return asNumber + ' ms';
        return (asNumber / 1000).toFixed(2) + ' s';
      }

      function formatDateTime(isoValue) {
        if (!isoValue) return null;
        const date = new Date(isoValue);
        if (Number.isNaN(date.getTime())) return isoValue;
        return new Intl.DateTimeFormat('es-CO', {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }).format(date);
      }

      function toDateTimeLocalValue(isoValue) {
        if (!isoValue) return '';
        const date = new Date(isoValue);
        if (Number.isNaN(date.getTime())) return '';
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hour = String(date.getHours()).padStart(2, '0');
        const minute = String(date.getMinutes()).padStart(2, '0');
        return year + '-' + month + '-' + day + 'T' + hour + ':' + minute;
      }

      function dateTimeLocalToIso(value) {
        if (!value) return null;
        const parsed = new Date(value);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
      }

      function getEvidenceType(filePath) {
        const name = evidenceFileName(filePath).toLowerCase();
        if (name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg') || name.endsWith('.webp')) {
          return 'image';
        }
        if (name.endsWith('.html') || name.endsWith('.htm')) {
          return 'html';
        }
        return 'other';
      }

      function buildEvidenceLinks(outage) {
        const links = [];
        if (outage.screenshot_path) {
          const screenshotType = getEvidenceType(outage.screenshot_path);
          if (screenshotType === 'image') {
            links.push(
              '<a href="/evidences/' + evidenceFileName(outage.screenshot_path) + '" target="_blank">Pantallazo</a>'
            );
          } else if (screenshotType === 'html') {
            links.push(
              '<a href="/evidences/' + evidenceFileName(outage.screenshot_path) + '" target="_blank">HTML</a>'
            );
          } else {
            links.push(
              '<a href="/evidences/' + evidenceFileName(outage.screenshot_path) + '" target="_blank">Archivo</a>'
            );
          }
        }
        if (outage.dom_snapshot_path) {
          const domType = getEvidenceType(outage.dom_snapshot_path);
          const domLabel = domType === 'image' ? 'Pantallazo' : (domType === 'html' ? 'HTML' : 'Archivo');
          links.push(
            '<a href="/evidences/' + evidenceFileName(outage.dom_snapshot_path) + '" target="_blank">' + domLabel + '</a>'
          );
        }
        return links.length ? links.join(' | ') : '-';
      }

      function updateSelectedLabel() {
        const label = document.getElementById('selected-outage-label');
        label.textContent = selectedOutageId ? ('Seleccionado: #' + selectedOutageId) : 'Ninguno seleccionado';
      }

      function wireRowSelection() {
        const radios = Array.from(document.querySelectorAll('input[name="selected-outage"]'));
        radios.forEach(function(radio) {
          radio.addEventListener('change', function() {
            selectedOutageId = Number.parseInt(radio.value, 10);
            updateSelectedLabel();
            document.querySelectorAll('#outages-body tr').forEach(function(row) {
              row.classList.remove('selected-row');
            });
            const selectedRow = radio.closest('tr');
            if (selectedRow) {
              selectedRow.classList.add('selected-row');
            }
          });
        });
      }

      async function refresh() {
        const status = await fetch('/api/status').then(r => r.json());
        const outages = await fetch('/api/outages').then(r => r.json());

        document.getElementById('url').textContent = status.monitoredUrl;
        const monitorUrlInput = document.getElementById('monitor-url');
        const runtimeUrl = status.monitoredUrl || '';
        const draftUrl = monitorUrlInput.value.trim();
        const hasUnsavedDraft = Boolean(draftUrl && draftUrl !== lastSyncedMonitorUrl);
        if (!hasUnsavedDraft) {
          monitorUrlInput.value = runtimeUrl;
          lastSyncedMonitorUrl = runtimeUrl;
        }
        const stateEl = document.getElementById('state');
        stateEl.textContent = status.runtimeState;
        stateEl.className = 'pill ' + (status.runtimeState || '').toLowerCase();
        document.getElementById('last-check').textContent =
          status.latestCheck?.checked_at || 'Sin registros';
        const windowEl = document.getElementById('monitor-window');
        const startAt = formatDateTime(status.monitorWindow?.startAt);
        const endAt = formatDateTime(status.monitorWindow?.endAt);
        if (startAt || endAt) {
          const fromLabel = startAt || 'inmediato';
          const toLabel = endAt || 'sin fin';
          const runtimeLabel = status.monitorRunning
            ? 'activo'
            : status.monitorWaitingStart
            ? 'en espera de inicio'
            : 'finalizado';
          windowEl.textContent = fromLabel + ' -> ' + toLabel + ' (' + runtimeLabel + ')';
        } else {
          windowEl.textContent = 'Siempre activo';
        }
        if (!isEditingScheduleWindow) {
          document.getElementById('monitor-start-at').value = toDateTimeLocalValue(status.monitorWindow?.startAt);
          document.getElementById('monitor-end-at').value = toDateTimeLocalValue(status.monitorWindow?.endAt);
        }

        const tbody = document.getElementById('outages-body');
        const selectedStillExists = outages.some(o => o.id === selectedOutageId);
        if (!selectedStillExists) {
          selectedOutageId = null;
        }
        updateSelectedLabel();

        tbody.innerHTML = outages.map(o => {
          const isSelected = o.id === selectedOutageId;
          const rowClass = isSelected ? ' class="selected-row"' : '';
          const checkedAttr = isSelected ? ' checked' : '';
          const evidenceLinks = buildEvidenceLinks(o);
          const executionDate = formatDateOnly(o.started_at);
          const executionTime = formatTimeOnly(o.started_at);
          const recoveryTime = formatTimeOnly(o.recovered_at);
          const testDuration = formatTestDuration(o.test_duration_ms);
          return '<tr' + rowClass + '>' +
            '<td><input type="radio" name="selected-outage" value="' + o.id + '"' + checkedAttr + ' /></td>' +
            '<td>' + executionDate + '<br/><small>' + executionTime + '</small></td>' +
            '<td>' + (o.recovered_at ? recoveryTime : 'Caido') + '</td>' +
            '<td>' + testDuration + '</td>' +
            '<td>' + ((o.error_code || 'N/A') + ' - ' + (o.error_message || '')) + '</td>' +
            '<td>' + evidenceLinks + '</td>' +
          '</tr>';
        }).join('');
        wireRowSelection();
      }

      document.getElementById('url-form').addEventListener('submit', async function(event) {
        event.preventDefault();
        const feedbackEl = document.getElementById('url-feedback');
        const inputEl = document.getElementById('monitor-url');
        const runTestBtn = document.getElementById('run-test-btn');
        const url = inputEl.value.trim();
        if (!url) {
          feedbackEl.textContent = 'Ingresa una URL valida.';
          return;
        }

        runTestBtn.disabled = true;
        setProgressState('running', 'Ejecutando prueba y recolectando evidencia...');
        feedbackEl.textContent = 'Actualizando URL y ejecutando verificacion...';
        try {
          const response = await fetch('/api/monitor-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url }),
          });
          const result = await response.json();
          if (!response.ok) {
            throw new Error(result.error || 'Error al actualizar URL');
          }
          const status = result?.checkResult?.status || 'UNKNOWN';
          if (status === 'UP') {
            setProgressState('success', 'Prueba exitosa: servicio en funcionamiento (100%).');
            feedbackEl.textContent = 'URL actualizada y prueba exitosa. Se agrego evidencia del funcionamiento.';
          } else {
            setProgressState('error', 'Prueba finalizada con falla detectada.');
            feedbackEl.textContent = 'URL actualizada y prueba con falla. Se agrego evidencia del evento.';
          }
          lastSyncedMonitorUrl = result.monitoredUrl || '';
          await refresh();
        } catch (error) {
          setProgressState('error', 'Error al ejecutar la prueba.');
          feedbackEl.textContent = error.message || 'No fue posible actualizar la URL';
        } finally {
          runTestBtn.disabled = false;
        }
      });

      document.getElementById('schedule-form').addEventListener('submit', async function(event) {
        event.preventDefault();
        const saveBtn = document.getElementById('save-schedule-btn');
        const feedbackEl = document.getElementById('schedule-feedback');
        const startInput = document.getElementById('monitor-start-at');
        const endInput = document.getElementById('monitor-end-at');
        const startAt = dateTimeLocalToIso(startInput.value);
        const endAt = dateTimeLocalToIso(endInput.value);

        saveBtn.disabled = true;
        feedbackEl.textContent = 'Guardando tarea programada...';
        try {
          const response = await fetch('/api/monitor-schedule', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ startAt, endAt }),
          });
          const result = await response.json();
          if (!response.ok) {
            throw new Error(result.error || 'No fue posible guardar la tarea programada');
          }
          const fromLabel = formatDateTime(result.monitorWindow?.startAt) || 'inmediato';
          const toLabel = formatDateTime(result.monitorWindow?.endAt) || 'sin fin';
          feedbackEl.textContent = 'Tarea programada actualizada: ' + fromLabel + ' -> ' + toLabel + '.';
          await refresh();
        } catch (error) {
          feedbackEl.textContent = error.message || 'No fue posible guardar la tarea programada';
        } finally {
          saveBtn.disabled = false;
        }
      });

      const monitorUrlInput = document.getElementById('monitor-url');
      monitorUrlInput.addEventListener('focus', function() {
        isEditingMonitorUrl = true;
      });
      monitorUrlInput.addEventListener('blur', function() {
        isEditingMonitorUrl = false;
      });
      const monitorStartInput = document.getElementById('monitor-start-at');
      const monitorEndInput = document.getElementById('monitor-end-at');
      [monitorStartInput, monitorEndInput].forEach(function(input) {
        input.addEventListener('focus', function() {
          isEditingScheduleWindow = true;
        });
        input.addEventListener('blur', function() {
          isEditingScheduleWindow = false;
        });
      });

      document.getElementById('delete-outage-btn').addEventListener('click', async function() {
        const feedbackEl = document.getElementById('outage-feedback');
        if (!selectedOutageId) {
          feedbackEl.textContent = 'Selecciona un registro antes de borrar.';
          return;
        }

        const confirmed = window.confirm('Se borrara el incidente #' + selectedOutageId + '. Deseas continuar?');
        if (!confirmed) {
          return;
        }

        feedbackEl.textContent = 'Borrando incidente...';
        try {
          const response = await fetch('/api/outages/' + selectedOutageId, { method: 'DELETE' });
          const result = await response.json();
          if (!response.ok) {
            throw new Error(result.error || 'No fue posible borrar el incidente');
          }
          feedbackEl.textContent = 'Incidente #' + result.deletedId + ' borrado correctamente.';
          selectedOutageId = null;
          updateSelectedLabel();
          await refresh();
        } catch (error) {
          feedbackEl.textContent = error.message || 'No fue posible borrar el incidente';
        }
      });

      refresh();
      setInterval(refresh, 10000);
    </script>
  </body>
</html>
    `);
  });

  return app;
}

module.exports = {
  createDashboardApp,
};
