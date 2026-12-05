CREATE TABLE IF NOT EXISTS device_inbox (
  device_id TEXT PRIMARY KEY REFERENCES device(id) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  registration TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS device_inbox_revoke
AFTER UPDATE OF revoked_at ON device
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  DELETE FROM device_inbox WHERE device_id = NEW.id;
END;
