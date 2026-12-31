// Database migration for the optional quota service outbox table.
// Intentionally has NO foreign key to users so account.close events survive user deletion.
// Idempotent for both SQLite and MySQL.

function migrateQuotaSqlite(sqlite) {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS quota_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  request_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  user_id TEXT NOT NULL,
  hold_id TEXT,
  status TEXT NOT NULL DEFAULT 'started',
  payload TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_outbox_status_retry ON quota_outbox(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_quota_outbox_status_created ON quota_outbox(status, created_at);
`);
}

async function migrateQuotaMysql(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS quota_outbox (
    id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    request_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    kind VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_id VARCHAR(37) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    hold_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
    status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'started',
    payload MEDIUMTEXT NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    next_retry_at BIGINT NOT NULL DEFAULT 0,
    last_error VARCHAR(500),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    UNIQUE KEY uk_quota_outbox_request_key (request_key),
    KEY idx_quota_outbox_status_retry (status, next_retry_at),
    KEY idx_quota_outbox_status_created (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

module.exports = {
  migrateQuotaSqlite,
  migrateQuotaMysql,
};
