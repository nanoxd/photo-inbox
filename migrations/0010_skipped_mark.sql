-- A processed mark can record that a photo was skipped, with the reason (for
-- example "blurry" or "not an item"). NULL on a set mark means it was done.
-- Skipped photos count as handled, like done ones, except that only done marks
-- empty the batch's trash.
ALTER TABLE images ADD COLUMN processed_skip_reason TEXT;
