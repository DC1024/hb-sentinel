-- hb-sentinel 初始化表结构
-- 执行：wrangler d1 execute hb-sentinel --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS nodes (
  id          TEXT PRIMARY KEY,
  label       TEXT,
  token       TEXT NOT NULL,
  threshold_s INTEGER DEFAULT 180,
  enabled     INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS node_state (
  node_id     TEXT PRIMARY KEY,
  state       TEXT DEFAULT 'UNKNOWN',
  since       INTEGER DEFAULT 0,
  last_seen   INTEGER DEFAULT 0,
  seq         INTEGER DEFAULT 0,
  boot_id     TEXT,
  payload     TEXT,
  notified    INTEGER DEFAULT 0,
  maint_until INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS check_state (
  node_id  TEXT,
  check_id TEXT,
  state    TEXT DEFAULT 'OK',
  since    INTEGER DEFAULT 0,
  fails    INTEGER DEFAULT 0,
  PRIMARY KEY (node_id, check_id)
);

CREATE TABLE IF NOT EXISTS container_state (
  node_id     TEXT,
  name        TEXT,
  baseline    INTEGER DEFAULT 1,
  ignored     INTEGER DEFAULT 0,
  last_state  TEXT DEFAULT '',
  last_health TEXT DEFAULT '',
  last_status TEXT DEFAULT '',
  alert_state TEXT DEFAULT 'OK',
  since       INTEGER DEFAULT 0,
  fails       INTEGER DEFAULT 0,
  last_seen   INTEGER DEFAULT 0,
  PRIMARY KEY (node_id, name)
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER,
  node_id TEXT,
  kind    TEXT,
  channel TEXT,
  ok      INTEGER,
  detail  TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

-- 巡检策略开关（控制台「巡检与通知策略」面板读写）
-- 无记录时 Worker 默认全部开启，因此升级已有部署只需执行本建表语句，无需插入初始行
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '1',
  updated_at INTEGER DEFAULT 0
);
