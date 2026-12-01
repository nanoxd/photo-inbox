-- Retention now counts from a batch's last activity (batches.updated_at), which
-- processed marks also update from now on. Before this, marks did not touch
-- updated_at, so move it forward to the latest current mark where that is later.
-- Every other kind of activity already set updated_at.
UPDATE batches SET updated_at = (SELECT MAX(i.processed_at) FROM images i WHERE i.batch_id = batches.id)
WHERE (SELECT MAX(i.processed_at) FROM images i WHERE i.batch_id = batches.id) > updated_at;
