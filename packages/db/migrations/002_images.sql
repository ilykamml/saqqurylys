-- Original image binaries are private. A visual verdict never grants publication rights.
CREATE TABLE image_assets (
  id text PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  sha256 varchar(64) NOT NULL UNIQUE CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  storage_key text NOT NULL UNIQUE CHECK (storage_key ~ '^private/[a-f0-9]{2}/[a-f0-9]{64}$'),
  media_type text NOT NULL CHECK (media_type IN ('image/jpeg','image/png','image/webp')),
  byte_length integer NOT NULL CHECK (byte_length > 0 AND byte_length <= 20971520),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  fingerprint jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Also remember SHA values of verified transformations, without retaining another binary.
CREATE TABLE image_asset_hashes (
  sha256 varchar(64) PRIMARY KEY CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  asset_id text NOT NULL REFERENCES image_assets(id),
  match_method text NOT NULL,
  match_score double precision NOT NULL CHECK (match_score BETWEEN 0 AND 1),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX image_asset_hashes_asset ON image_asset_hashes(asset_id);

CREATE TABLE image_origins (
  id text PRIMARY KEY,
  job_id text NOT NULL REFERENCES jobs(id),
  project_id text NOT NULL REFERENCES projects(id),
  source_id text NOT NULL REFERENCES sources(id),
  source_version_id text NOT NULL REFERENCES source_versions(id),
  asset_id text REFERENCES image_assets(id),
  source_url text NOT NULL,
  image_url text NOT NULL,
  provenance jsonb NOT NULL,
  placement text NOT NULL CHECK (placement IN ('project_gallery','article','advertisement','unknown')),
  caption text,
  alt text,
  author text,
  declared_width integer,
  declared_height integer,
  identity_status text NOT NULL CHECK (identity_status IN ('matched','ambiguous')),
  native_project_gallery boolean NOT NULL,
  ai_use_permitted boolean NOT NULL,
  public_display_permitted boolean NOT NULL,
  observed_sha256 varchar(64),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','stored','reviewed','blocked','failed')),
  error text,
  observed_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX image_origins_job ON image_origins(job_id);
CREATE INDEX image_origins_project_asset ON image_origins(project_id,asset_id);
CREATE INDEX image_origins_version ON image_origins(source_version_id);

CREATE TABLE image_reviews (
  project_id text NOT NULL REFERENCES projects(id),
  asset_id text NOT NULL REFERENCES image_assets(id),
  model text NOT NULL,
  policy_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('reviewing','completed','failed')),
  origin_id text NOT NULL REFERENCES image_origins(id),
  claim_token text,
  lease_until timestamptz,
  relevance text CHECK (relevance IN ('project','unrelated','uncertain')),
  category text CHECK (category IN ('construction','completed','render','floorplan','interior','map','person','logo','other')),
  beauty_score integer CHECK (beauty_score BETWEEN 0 AND 100),
  confidence double precision CHECK (confidence BETWEEN 0 AND 1),
  result jsonb,
  error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,asset_id,model,policy_version),
  CHECK (status <> 'completed' OR (result IS NOT NULL AND relevance IS NOT NULL AND category IS NOT NULL AND beauty_score IS NOT NULL AND confidence IS NOT NULL))
);
CREATE INDEX image_reviews_accepted ON image_reviews(project_id,model,policy_version,beauty_score DESC,asset_id)
  WHERE status='completed' AND relevance='project';
