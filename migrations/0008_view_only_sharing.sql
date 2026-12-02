-- Keep existing editors; allow owners to grant preview-only access as well.
CREATE TABLE batch_members_new (
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (batch_id, email)
);
INSERT INTO batch_members_new (batch_id, email, role, added_by, added_at)
  SELECT batch_id, email, 'editor', added_by, added_at FROM batch_members;
DROP TABLE batch_members;
ALTER TABLE batch_members_new RENAME TO batch_members;
CREATE INDEX batch_members_email ON batch_members (email);
