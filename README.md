# Monitorizacion de Disponibilidad + Evidencias

Servicio Node.js que monitorea una URL en intervalos configurables, captura evidencia automatica cuando detecta falla y registra el ciclo completo de caida/recuperacion.

## Funcionalidades implementadas

- Health check periodico por HTTP (`200` = en linea, `4xx/5xx/timeout` = caido).
- Clasificacion de estado en cada prueba: `UP` (normal), `ERROR` (HTTP 200 con contenido de error) y `DOWN`.
- Captura automatica de evidencia al detectar caida:
  - Pantallazo (`PNG`) con Puppeteer.
  - Snapshot del DOM (`HTML`).
- Ventana automatica opcional de monitoreo por rango (`fecha inicio` a `fecha fin`).
- Bitacora persistente en PostgreSQL:
  - Historial de chequeos.
  - Incidentes de caida con inicio, recuperacion y duracion.
- Alertas preventivas:
  - Webhook (Slack, Teams, Discord, etc.).
  - Correo SMTP.
- Dashboard para visualizar estado actual e historial de caidas.
- Interfaz grafica para cambiar la URL a monitorear sin reiniciar.

## Instalacion

```bash
npm install
```

Si tu entorno no descarga Chromium/Chrome automaticamente para Puppeteer, ejecuta:

```bash
npx puppeteer browsers install chrome
```

## Configuracion

1. Copia variables de entorno:

```bash
copy .env.example .env
```

2. Edita `.env` con la URL real y tus canales de alerta.

Configura la conexion a PostgreSQL con `DATABASE_URL` o con variables `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` y `PGDATABASE`.

Variables recomendadas para portales con protecciones anti-bot:

- `MONITOR_USER_AGENT`: define un User-Agent explicito para el chequeo HTTP.
- `CAPTURE_BROWSER_EVIDENCE=false`: evita abrir navegador automatizado para evidencia (solo guarda snapshot HTML), util cuando seguridad interna bloquea automatizacion.
- `MONITOR_START_AT`: fecha/hora de inicio automatica en formato ISO (`2026-04-22T08:00:00-05:00`).
- `MONITOR_END_AT`: fecha/hora de fin automatica en formato ISO.
- `MONITOR_ERROR_KEYWORDS`: palabras separadas por coma para detectar respuestas con error aunque el HTTP sea `200`. Ejemplo: `error interno,servicio no disponible,mantenimiento`.

## Ejecucion

```bash
npm start
```

Luego abre:

- Dashboard: `http://localhost:3000`
- API estado: `http://localhost:3000/api/status`
- API incidentes: `http://localhost:3000/api/outages`

En el dashboard puedes usar el campo **Sitio a probar** para actualizar la URL monitoreada y ejecutar una verificacion inmediata.

## Estructura de datos de incidentes

Cada registro de `outages` incluye:

- `started_at`: fecha/hora exacta de inicio de la caida.
- `recovered_at`: fecha/hora de restablecimiento.
- `duration_seconds`: duracion total.
- `url`, `error_code`, `error_message`.
- `screenshot_path`, `dom_snapshot_path`.
- `alert_sent_at`.

## Pruebas de aceptacion sugeridas

1. Configura una URL valida y ejecuta el servicio.
2. Fuerza una interrupcion (por ejemplo, cambia `MONITOR_URL` a una ruta que responda `500` o una URL no disponible).
3. Verifica que:
   - El estado cambia a `DOWN` en el dashboard.
   - Se genera evidencia en `/evidences`.
   - Se registra incidente en `/api/outages`.
   - Se dispara alerta por webhook/email si estan configurados.
4. Restaura la URL correcta y confirma `recovered_at` + `duration_seconds`.
