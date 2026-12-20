// Relay 短期授权票据表：只存哈希，票据明文只在签发响应中出现一次。
// 该迁移在 users/auth_sessions 建好之后执行，SQLite 与 MySQL 各自幂等。
function migrateRelayGrantsSqlite(sqlite) {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS relay_grants (
  grant_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relay_grants_expiry ON relay_grants(expires_at);
CREATE INDEX IF NOT EXISTS idx_relay_grants_used ON relay_grants(used_at);
`);
}

async function migrateRelayGrantsMysql(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS relay_grants (
    grant_hash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    user_id VARCHAR(37) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    session_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    issuer VARCHAR(255) NOT NULL,
    audience VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    \`scope\` VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name VARCHAR(128),
    expires_at BIGINT NOT NULL,
    used_at BIGINT,
    created_at BIGINT NOT NULL,
    KEY idx_relay_grants_expiry (expires_at),
    KEY idx_relay_grants_used (used_at),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES auth_sessions(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

module.exports = { migrateRelayGrantsSqlite, migrateRelayGrantsMysql };
