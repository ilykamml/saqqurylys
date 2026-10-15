ALTER TABLE image_reviews ADD COLUMN context_hash varchar(64)
  CHECK (context_hash IS NULL OR context_hash ~ '^[a-f0-9]{64}$');
