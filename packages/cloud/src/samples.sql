CREATE TABLE IF NOT EXISTS sample (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  platform TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  responses_json TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS sample_user_uploaded ON sample(user_id, uploaded_at DESC, id);
CREATE INDEX IF NOT EXISTS sample_expiry ON sample(expires_at);
