CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  request_hash TEXT,
  body TEXT,
  environment_json TEXT,
  policy_version TEXT,
  expected_images INTEGER,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'needs_info', 'scheduled', 'in_progress', 'released', 'declined')),
  revision INTEGER NOT NULL DEFAULT 1,
  evidence_json TEXT,
  submitted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  withdrawn_at INTEGER,
  erased_at INTEGER,
  UNIQUE (user_id, client_id)
) STRICT;

CREATE INDEX IF NOT EXISTS feedback_user_time ON feedback(user_id, submitted_at);
CREATE INDEX IF NOT EXISTS feedback_user_status ON feedback(user_id, status);
CREATE INDEX IF NOT EXISTS feedback_live_expiry ON feedback(expires_at) WHERE erased_at IS NULL;

CREATE TABLE IF NOT EXISTS feedback_number (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  last_number INTEGER NOT NULL CHECK (last_number >= 0)
) STRICT;

INSERT OR IGNORE INTO feedback_number VALUES (1, 0);

CREATE TABLE IF NOT EXISTS feedback_message (
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  round INTEGER NOT NULL CHECK (round > 0),
  sender TEXT NOT NULL CHECK (sender IN ('owner', 'submitter')),
  client_id TEXT NOT NULL,
  body TEXT,
  policy_version TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (feedback_id, round, sender),
  UNIQUE (feedback_id, sender, client_id)
) STRICT;

CREATE TABLE IF NOT EXISTS feedback_image (
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  filename TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  hash TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (feedback_id, client_id)
) STRICT;

CREATE TABLE IF NOT EXISTS feedback_event (
  id INTEGER PRIMARY KEY,
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  evidence_json TEXT,
  undoes_event_id INTEGER REFERENCES feedback_event(id),
  revision INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS feedback_event_history ON feedback_event(feedback_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS feedback_event_undo ON feedback_event(undoes_event_id) WHERE undoes_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS feedback_usage (
  feedback_id TEXT PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  submitted_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS feedback_usage_user_time ON feedback_usage(user_id, submitted_at);
CREATE INDEX IF NOT EXISTS feedback_usage_time ON feedback_usage(submitted_at);

CREATE TABLE IF NOT EXISTS feedback_daily_usage (
  utc_day_start INTEGER PRIMARY KEY,
  submissions INTEGER NOT NULL CHECK (submissions > 0)
) STRICT;

CREATE TABLE IF NOT EXISTS feedback_cleanup (
  feedback_id TEXT PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
  queued_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS feedback_reply_images (
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  round INTEGER NOT NULL CHECK (round > 0),
  client_id TEXT NOT NULL,
  expected_images INTEGER NOT NULL CHECK (expected_images > 0),
  policy_version TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (feedback_id, round),
  UNIQUE (feedback_id, client_id)
) STRICT;

CREATE TABLE IF NOT EXISTS feedback_image_slot (
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  error_code TEXT,
  source_hash TEXT,
  CHECK ((error_code IS NULL) <> (source_hash IS NULL)),
  PRIMARY KEY (feedback_id, client_id)
) STRICT;

CREATE TABLE IF NOT EXISTS feedback_image_reservation (
  id TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS feedback_image_reservation_feedback ON feedback_image_reservation(feedback_id);
CREATE INDEX IF NOT EXISTS feedback_image_reservation_expiry ON feedback_image_reservation(expires_at);
