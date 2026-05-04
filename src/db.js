const { Pool } = require("pg");
const {
  databaseUrl,
  pgHost,
  pgPort,
  pgUser,
  pgPassword,
  pgDatabase,
  pgSsl,
  pgRejectUnauthorized,
} = require("./config");

const buildConnectionConfig = () => {
  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      ssl: pgSsl ? { rejectUnauthorized: pgRejectUnauthorized } : false,
    };
  }

  return {
    host: pgHost,
    port: pgPort,
    user: pgUser,
    password: pgPassword,
    database: pgDatabase,
    ssl: pgSsl ? { rejectUnauthorized: pgRejectUnauthorized } : false,
  };
};

const db = new Pool(buildConnectionConfig());

function toPgSql(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

async function run(sql, params = []) {
  const result = await db.query(toPgSql(sql), params);
  const insertedId = result.rows?.[0]?.id ?? null;
  return {
    changes: result.rowCount ?? 0,
    lastID: insertedId,
  };
}

async function get(sql, params = []) {
  const result = await db.query(toPgSql(sql), params);
  return result.rows[0] || null;
}

async function all(sql, params = []) {
  const result = await db.query(toPgSql(sql), params);
  return result.rows;
}

async function initDatabase() {
  await run(`
    CREATE TABLE IF NOT EXISTS checks (
      id BIGSERIAL PRIMARY KEY,
      checked_at TEXT NOT NULL,
      url TEXT NOT NULL,
      status TEXT NOT NULL,
      http_code INTEGER,
      response_time_ms INTEGER,
      error_message TEXT
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS outages (
      id BIGSERIAL PRIMARY KEY,
      url TEXT NOT NULL,
      started_at TEXT NOT NULL,
      recovered_at TEXT,
      duration_seconds INTEGER,
      error_code INTEGER,
      error_message TEXT,
      screenshot_path TEXT,
      dom_snapshot_path TEXT,
      alert_sent_at TEXT
    )
  `);
}

module.exports = {
  db,
  run,
  get,
  all,
  initDatabase,
};
