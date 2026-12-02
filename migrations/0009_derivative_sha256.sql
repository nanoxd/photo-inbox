-- SHA-256 of the agent JPEG, so an agent copying photos elsewhere can verify each
-- download. NULL for JPEGs made before this column existed.
ALTER TABLE images ADD COLUMN derivative_sha256 TEXT;
