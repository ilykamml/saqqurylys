CREATE TABLE resident_bot_sessions (
  telegram_user_id text NOT NULL,
  chat_id text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('city','projects','composing')),
  city_id text REFERENCES regions(id),
  project_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(project_ids)='array'),
  project_page integer NOT NULL DEFAULT 1 CHECK (project_page > 0),
  draft_submission_id text,
  compose_message_id bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (telegram_user_id, chat_id)
);

CREATE TABLE resident_submissions (
  id text PRIMARY KEY,
  receipt_number bigserial UNIQUE NOT NULL,
  dataset text NOT NULL CHECK (dataset IN ('demo','production')),
  telegram_user_id text NOT NULL,
  chat_id text NOT NULL,
  city_id text NOT NULL REFERENCES regions(id),
  project_id text NOT NULL REFERENCES projects(id),
  project_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','processing','accepted','partial','rejected','failed','cancelled')),
  receipt_message_id bigint,
  receipt_delivery text NOT NULL DEFAULT 'pending' CHECK (receipt_delivery IN ('pending','delivered')),
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, telegram_user_id, chat_id)
);
ALTER TABLE resident_bot_sessions ADD CONSTRAINT resident_session_draft_fk
  FOREIGN KEY (draft_submission_id) REFERENCES resident_submissions(id);
CREATE INDEX resident_submission_user_recent ON resident_submissions(telegram_user_id, submitted_at DESC)
  WHERE submitted_at IS NOT NULL;
CREATE INDEX resident_submission_processing ON resident_submissions(status, submitted_at)
  WHERE status='processing';

CREATE TABLE resident_submission_messages (
  chat_id text NOT NULL,
  message_id bigint NOT NULL,
  telegram_user_id text NOT NULL,
  submission_id text NOT NULL REFERENCES resident_submissions(id),
  media_group_id text,
  message_date timestamptz NOT NULL,
  message_text text NOT NULL DEFAULT '',
  media jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(media)='array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX resident_message_submission ON resident_submission_messages(submission_id, message_id);
CREATE INDEX resident_message_album ON resident_submission_messages(submission_id, media_group_id) WHERE media_group_id IS NOT NULL;

CREATE TABLE resident_submission_items (
  id text PRIMARY KEY,
  submission_id text NOT NULL REFERENCES resident_submissions(id),
  ordinal integer NOT NULL CHECK (ordinal > 0),
  kind text NOT NULL CHECK (kind IN ('appeal','document','url')),
  status text NOT NULL CHECK (status IN ('queued','processing','accepted','unrelated','rejected','failed','partial')),
  payload jsonb NOT NULL,
  material_id text REFERENCES materials(id),
  relevance_job_id text,
  semantic_job_id text,
  report_id text,
  result_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (submission_id, ordinal)
);
CREATE INDEX resident_item_submission ON resident_submission_items(submission_id, ordinal);
CREATE INDEX resident_item_processing ON resident_submission_items(status, updated_at)
  WHERE status IN ('queued','processing');

CREATE TABLE resident_bot_updates (
  update_id bigint PRIMARY KEY,
  dataset text NOT NULL CHECK (dataset IN ('demo','production')),
  status text NOT NULL CHECK (status IN ('processing','pending','processed')),
  update_payload jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX resident_bot_update_replay ON resident_bot_updates(updated_at, update_id)
  WHERE status='pending';
