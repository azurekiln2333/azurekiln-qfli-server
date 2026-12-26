// 账号项目清单：只新增三张表，不改动任何旧表。
//
// account_projects         一行一个项目，保存名字和仓库绑定。不存代码，不存任何平台令牌。
// account_project_devices  哪台设备有这个项目。单独成表，设备上报状态不会和改绑定互相冲突。
// account_project_cursors  每个账号一行递增序号。写入先锁这一行，所以序号按提交顺序递增，
//                          客户端用它只取上次之后变过的项目。
function migrateProjectRegistrySqlite(sqlite) {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS account_projects (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  primary_remote TEXT,
  remote_key TEXT,
  repo_key TEXT,
  mirrors TEXT NOT NULL,
  default_branch TEXT,
  fork_of TEXT,
  cloud_project_id TEXT,
  version INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_account_projects_seq ON account_projects(user_id, seq);

CREATE TABLE IF NOT EXISTS account_project_devices (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, project_id, device_id)
);

CREATE TABLE IF NOT EXISTS account_project_cursors (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
);
`);
}

async function migrateProjectRegistryMysql(pool) {
  const userId = 'VARCHAR(37) CHARACTER SET ascii COLLATE ascii_bin';
  const entityId = 'VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin';
  const hash = 'CHAR(64) CHARACTER SET ascii COLLATE ascii_bin';
  await pool.query(`CREATE TABLE IF NOT EXISTS account_projects (
    user_id ${userId} NOT NULL,
    id ${entityId} NOT NULL,
    name VARCHAR(100) NOT NULL,
    primary_remote TEXT,
    remote_key ${hash},
    repo_key ${hash},
    mirrors TEXT NOT NULL,
    default_branch VARCHAR(255),
    fork_of VARCHAR(512),
    cloud_project_id ${entityId},
    version INT NOT NULL,
    seq BIGINT NOT NULL,
    deleted TINYINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, id),
    KEY idx_account_projects_seq (user_id, seq),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS account_project_devices (
    user_id ${userId} NOT NULL,
    project_id ${entityId} NOT NULL,
    device_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    device_name VARCHAR(64) NOT NULL,
    state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, project_id, device_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS account_project_cursors (
    user_id ${userId} PRIMARY KEY,
    seq BIGINT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

module.exports = { migrateProjectRegistrySqlite, migrateProjectRegistryMysql };
