-- Deleting an uploaded photo moves it to the batch's trash instead of removing
-- it. deleted_at is NULL for live photos. Trashed photos are hidden from agent
-- links and can be restored by the owner or people the batch is shared with
-- until every live photo in the batch is uploaded and marked processed; then
-- they, and their stored files, are permanently deleted.
ALTER TABLE images ADD COLUMN deleted_at TEXT;
ALTER TABLE images ADD COLUMN deleted_by TEXT;
