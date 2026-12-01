-- People a batch is shared with become editors: they can rename the batch,
-- edit its notes, and add, retry and delete photos. Deleting the batch,
-- sharing, originals and agent links stay with the owner.
-- SQLite cannot change a CHECK constraint, so rebuild the table; existing
-- viewers become editors. Nothing references batch_members, so it can be dropped.
CREATE TABLE batch_members_new (
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor')),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (batch_id, email)
);
INSERT INTO batch_members_new (batch_id, email, role, added_by, added_at)
  SELECT batch_id, email, 'editor', added_by, added_at FROM batch_members;
DROP TABLE batch_members;
ALTER TABLE batch_members_new RENAME TO batch_members;
CREATE INDEX batch_members_email ON batch_members (email);
