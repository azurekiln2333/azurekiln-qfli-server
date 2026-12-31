// Multi-device Relay registry table: stores only non-secret device metadata.
// Runs after users/auth_sessions migrations; idempotent on both SQLite and MySQL.
function migrateRelayDevicesSqlite(sqlite) {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS relay_devices (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  host TEXT,
  host_name TEXT,
  platform TEXT,
  os TEXT,
  os_version TEXT,
  relay_url TEXT,
  reachability TEXT NOT NULL DEFAULT 'unknown',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  preferred_projects_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_relay_devices_user_updated ON relay_devices(user_id, updated_at);
`);
}

async function migrateRelayDevicesMysql(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS relay_devices (
    user_id VARCHAR(37) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    device_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    label VARCHAR(128) NOT NULL DEFAULT '',
    host VARCHAR(255),
    host_name VARCHAR(255),
    platform VARCHAR(64),
    os VARCHAR(64),
    os_version VARCHAR(64),
    relay_url VARCHAR(512),
    reachability VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
    capabilities_json TEXT NOT NULL,
    preferred_projects_json TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    last_seen_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, device_id),
    KEY idx_relay_devices_user_updated (user_id, updated_at),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

module.exports = { migrateRelayDevicesSqlite, migrateRelayDevicesMysql };
