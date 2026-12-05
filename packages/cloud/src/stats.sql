CREATE TABLE stat_account (
  user_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  group_name TEXT,
  last_collected_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('ok', 'auth_expired', 'paused')),
  paused_until INTEGER,
  device_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, account_key)
) STRICT;

CREATE TABLE stat_post (
  user_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  url TEXT,
  title TEXT,
  published_at INTEGER,
  duration_s REAL,
  metrics_json TEXT,
  checkpoints_json TEXT,
  multiple REAL,
  delivery_scope TEXT,
  work_key TEXT,
  cut TEXT,
  language TEXT,
  gone INTEGER NOT NULL CHECK (gone IN (0, 1)),
  at INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (user_id, platform, external_id)
) STRICT;

CREATE TABLE stat_detail (
  user_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  retention_json TEXT,
  sources_json TEXT,
  device_id TEXT NOT NULL,
  PRIMARY KEY (user_id, platform, external_id)
) STRICT;

CREATE TABLE stat_comment (
  user_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  comments_json TEXT NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (user_id, platform, external_id)
) STRICT;
CREATE INDEX stat_comment_at ON stat_comment(at);

CREATE TABLE stat_version (
  user_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL
) STRICT;

-- Which publisher is signed in to which platform account; input to the collectFor assignment.
CREATE TABLE stat_login (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  state TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, account_key)
) STRICT;
CREATE INDEX stat_login_account ON stat_login(user_id, account_key);

-- Rate limit ledger, kept for one day.
CREATE TABLE stat_usage (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  records INTEGER NOT NULL
) STRICT;
CREATE INDEX stat_usage_device ON stat_usage(device_id, kind, at);
