-- Per-photo processed mark, so a person or an agent working through a batch
-- item by item can record where it is. NULL means not processed.
-- processed_by is the user's email, or "agent:<grant id>" for an agent link.
ALTER TABLE images ADD COLUMN processed_at TEXT;
ALTER TABLE images ADD COLUMN processed_by TEXT;

-- Agent links stay read-only unless created with this flag, which allows
-- exactly one write: setting or clearing the processed mark on the batch's photos.
ALTER TABLE grants ADD COLUMN can_mark_processed INTEGER NOT NULL DEFAULT 0;
