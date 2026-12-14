-- Pixel size of the agent JPEG, so the photo screen can reserve the photo's space
-- before it downloads. NULL for JPEGs made before this column existed, until
-- they are next served.
ALTER TABLE images ADD COLUMN derivative_width INTEGER;
ALTER TABLE images ADD COLUMN derivative_height INTEGER;
