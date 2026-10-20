-- Display copies are cached separately from original source bytes and source-variant hashes.
CREATE TABLE image_display_derivatives (
  asset_id text NOT NULL REFERENCES image_assets(id),
  observed_sha256 varchar(64) NOT NULL CHECK (observed_sha256 ~ '^[a-f0-9]{64}$'),
  sha256 varchar(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  storage_key text NOT NULL UNIQUE CHECK (storage_key = 'private/' || left(sha256,2) || '/' || sha256),
  media_type text NOT NULL CHECK (media_type = 'image/jpeg'),
  byte_length integer NOT NULL CHECK (byte_length > 0 AND byte_length <= 2097152),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(asset_id,observed_sha256)
);
