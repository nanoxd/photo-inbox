-- An optional note on one photo, giving whoever processes it context (for
-- example "the left one is the gift"). The batch notes stay for the whole batch.
ALTER TABLE images ADD COLUMN note TEXT NOT NULL DEFAULT '';
