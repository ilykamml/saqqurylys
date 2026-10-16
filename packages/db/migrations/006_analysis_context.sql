CREATE INDEX IF NOT EXISTS analysis_runs_context_key_idx
  ON analysis_runs ((stages ->> '__contextIdempotencyKey'));
