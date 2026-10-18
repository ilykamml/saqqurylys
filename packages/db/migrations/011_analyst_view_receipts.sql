-- Personal state is deliberately outside entity payloads and shared report snapshots.
CREATE TABLE analyst_view_receipts (
  actor_id text NOT NULL,
  dataset text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('assessment', 'material')),
  subject_id text NOT NULL,
  version_id text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, dataset, kind, subject_id, version_id)
);
