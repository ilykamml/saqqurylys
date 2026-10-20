CREATE TABLE pdf_exports (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  export_id uuid NOT NULL UNIQUE,
  dataset text NOT NULL CHECK (dataset IN ('demo','production')),
  sha256 varchar(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  project_id text NOT NULL,
  project_name text NOT NULL,
  report_id text,
  report_version integer CHECK (report_version IS NULL OR report_version > 0),
  author_id text NOT NULL,
  author_name text NOT NULL,
  author_role text NOT NULL CHECK (author_role IN ('admin','analyst')),
  exported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pdf_exports_hash_dataset_idx ON pdf_exports (dataset, sha256, exported_at DESC);
