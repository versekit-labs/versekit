CREATE TABLE IF NOT EXISTS sample (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  platform TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  payload_bytes INTEGER GENERATED ALWAYS AS (length(CAST(responses_json AS BLOB))) STORED,
  responses_json TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS sample_user_uploaded ON sample(user_id, uploaded_at DESC, id);
CREATE INDEX IF NOT EXISTS sample_expiry ON sample(expires_at);
CREATE INDEX IF NOT EXISTS sample_usage ON sample(user_id, payload_bytes);
