const { initDatabase } = require("./db");
const { createDashboardApp } = require("./dashboard");
const { startMonitor, getMonitoredUrl, getRuntimeState } = require("./monitor");
const {
  checkIntervalSeconds,
  dashboardPort,
  monitorStartAt,
  monitorEndAt,
} = require("./config");

async function bootstrap() {
  await initDatabase();

  const app = createDashboardApp();
  app.listen(dashboardPort, () => {
    console.log(`Dashboard activo en http://localhost:${dashboardPort}`);
    console.log(`URL monitoreada: ${getMonitoredUrl()}`);
  });

  startMonitor(checkIntervalSeconds);
  console.log(`Monitor iniciado cada ${checkIntervalSeconds} segundos.`);
  if (monitorStartAt || monitorEndAt) {
    const runtime = getRuntimeState();
    console.log(
      `Ventana automatica: ${runtime.monitorWindow.startAt || "inmediato"} -> ${
        runtime.monitorWindow.endAt || "sin fin"
      }`
    );
  }
}

bootstrap().catch((error) => {
  if (error?.code === "ECONNREFUSED") {
    console.error(
      "Fallo al inicializar servicio de monitorizacion: no se pudo conectar a PostgreSQL."
    );
    console.error(
      "Verifica que el servicio este iniciado y que PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE sean correctos."
    );
    console.error("Detalle tecnico:", error);
  } else {
    console.error("Fallo al inicializar servicio de monitorizacion:", error);
  }
  process.exit(1);
});
