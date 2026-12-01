-- Per-user settings. retention_days is how long after creation the user's own
-- batches are kept before they are permanently deleted with their photos,
-- stored files, shares and agent links. NULL (the default) means never.
-- Numbered after the trash migration so the order is the same whichever PR
-- merges first; D1 tracks applied migrations by name.
CREATE TABLE user_settings (
  email TEXT PRIMARY KEY,
  retention_days INTEGER CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 3650),
  updated_at TEXT NOT NULL
);
