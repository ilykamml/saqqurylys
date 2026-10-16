-- Preserve only an actually acquired anonymous public variant; the canonical image and its rights remain unchanged.
ALTER TABLE image_asset_hashes
  ADD COLUMN storage_key text,
  ADD COLUMN media_type text,
  ADD COLUMN byte_length integer,
  ADD COLUMN width integer,
  ADD COLUMN height integer,
  ADD CONSTRAINT image_asset_hashes_observed_file CHECK (
    (storage_key IS NULL AND media_type IS NULL AND byte_length IS NULL AND width IS NULL AND height IS NULL)
    OR
    (storage_key IS NOT NULL AND media_type IS NOT NULL AND byte_length IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL
      AND storage_key = 'private/' || left(sha256,2) || '/' || sha256
      AND media_type IN ('image/jpeg','image/png','image/webp')
      AND byte_length > 0 AND byte_length <= 20971520
      AND width > 0 AND height > 0 AND width::bigint * height <= 32000000)
  );
