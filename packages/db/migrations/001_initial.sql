CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE regions (
  id text PRIMARY KEY, parent_id text REFERENCES regions(id), kind text NOT NULL CHECK (kind IN ('country','region','city')),
  name text NOT NULL, name_kk text NOT NULL, discovery_enabled boolean NOT NULL DEFAULT false,
  public_enabled boolean NOT NULL DEFAULT false, schedules_enabled boolean NOT NULL DEFAULT false,
  timezone text NOT NULL, payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sources (
  id text PRIMARY KEY, adapter_id text NOT NULL, name text NOT NULL, base_url text, transport text NOT NULL,
  enabled boolean NOT NULL DEFAULT false, discovery_enabled boolean NOT NULL DEFAULT false,
  access_state text NOT NULL, rights text NOT NULL, "authorization" text NOT NULL,
  last_attempt_at timestamptz, last_success_at timestamptz, last_error text,
  payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE source_region_coverage (
  source_id text NOT NULL REFERENCES sources(id), region_id text NOT NULL REFERENCES regions(id),
  supported boolean NOT NULL, external_ids jsonb NOT NULL DEFAULT '{}', note text NOT NULL,
  PRIMARY KEY(source_id,region_id)
);
CREATE TABLE legal_entities (
  id text PRIMARY KEY, dataset text NOT NULL CHECK (dataset IN ('demo','production')),
  bin varchar(12) NOT NULL CHECK (bin ~ '^[0-9]{12}$'), official_name text NOT NULL,
  former_names text[] NOT NULL DEFAULT '{}', payload jsonb NOT NULL,
  UNIQUE(dataset,bin)
);
CREATE TABLE companies (
  id text PRIMARY KEY, dataset text NOT NULL CHECK (dataset IN ('demo','production')),
  name text NOT NULL, former_names text[] NOT NULL DEFAULT '{}', payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE brand_relations (
  id text PRIMARY KEY, company_id text NOT NULL REFERENCES companies(id), legal_entity_id text NOT NULL REFERENCES legal_entities(id),
  role text NOT NULL, valid_from date, valid_to date, basis text NOT NULL, confirmed boolean NOT NULL,
  evidence_ids text[] NOT NULL DEFAULT '{}', CHECK(valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
CREATE TABLE projects (
  id text PRIMARY KEY, dataset text NOT NULL CHECK (dataset IN ('demo','production')),
  name text NOT NULL, former_names text[] NOT NULL DEFAULT '{}', address text NOT NULL,
  region_id text NOT NULL REFERENCES regions(id), city_id text NOT NULL REFERENCES regions(id),
  company_id text REFERENCES companies(id), stage text NOT NULL CHECK (stage IN ('announced','design','construction','paused','commissioned','cancelled','unknown')),
  identity_status text NOT NULL, redirected_to text REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED,
  source_urls text[] NOT NULL DEFAULT '{}', payload jsonb NOT NULL,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX projects_region_stage ON projects(dataset,region_id,stage);
CREATE INDEX projects_name_search ON projects USING gin(to_tsvector('simple',name || ' ' || address));
CREATE TABLE project_parts (
  id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id), name text NOT NULL, stage text NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE participations (
  id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id), legal_entity_id text NOT NULL REFERENCES legal_entities(id),
  role text NOT NULL, valid_from date, valid_to date, basis text NOT NULL, confirmed boolean NOT NULL,
  evidence_ids text[] NOT NULL DEFAULT '{}', CHECK(valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
CREATE TABLE participation_parts (
  participation_id text NOT NULL REFERENCES participations(id), part_id text NOT NULL REFERENCES project_parts(id),
  PRIMARY KEY(participation_id,part_id)
);
CREATE TABLE source_records (
  id text PRIMARY KEY, dataset text NOT NULL, source_id text NOT NULL REFERENCES sources(id), external_id text NOT NULL,
  normalized_url text NOT NULL, project_id text REFERENCES projects(id), material_id text,
  first_seen_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL, last_successful_check_at timestamptz,
  payload jsonb NOT NULL, UNIQUE(dataset,source_id,external_id)
);
CREATE TABLE source_versions (
  id text PRIMARY KEY, source_record_id text NOT NULL REFERENCES source_records(id), source_id text NOT NULL REFERENCES sources(id),
  raw_hash varchar(64) NOT NULL, significant_hash varchar(64) NOT NULL, normalized_hash varchar(64) NOT NULL,
  storage_key text, public_storage_key text, content_type text NOT NULL, byte_length bigint NOT NULL,
  fetched_at timestamptz NOT NULL, source_created_at text, source_created_precision text NOT NULL,
  published_at text, published_precision text NOT NULL, source_modified_at text,
  status text NOT NULL, payload jsonb NOT NULL, UNIQUE(source_record_id,significant_hash)
);
CREATE TABLE fetch_observations (
  id text PRIMARY KEY, source_record_id text NOT NULL REFERENCES source_records(id), source_version_id text REFERENCES source_versions(id),
  observed_at timestamptz NOT NULL, raw_hash varchar(64), status text NOT NULL, http_status integer, error text, payload jsonb NOT NULL
);
CREATE TABLE materials (
  id text PRIMARY KEY, dataset text NOT NULL, title text NOT NULL, kind text NOT NULL,
  source_id text NOT NULL REFERENCES sources(id), url text, author text, language text NOT NULL,
  rights text NOT NULL, current_version_id text, original_publication_id text REFERENCES materials(id) DEFERRABLE INITIALLY DEFERRED,
  payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE source_records ADD CONSTRAINT source_records_material_fk FOREIGN KEY(material_id) REFERENCES materials(id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE material_versions (
  id text PRIMARY KEY, material_id text NOT NULL REFERENCES materials(id), source_version_id text NOT NULL REFERENCES source_versions(id),
  version integer NOT NULL, extraction_version text NOT NULL, extraction_status text NOT NULL,
  content_hash varchar(64) NOT NULL, text_content text NOT NULL, created_at timestamptz NOT NULL,
  payload jsonb NOT NULL, UNIQUE(material_id,version), UNIQUE(source_version_id,extraction_version)
);
CREATE TABLE evidence_fragments (
  id text PRIMARY KEY, material_id text NOT NULL REFERENCES materials(id), material_version_id text NOT NULL REFERENCES material_versions(id),
  source_version_id text NOT NULL REFERENCES source_versions(id), extraction_version text NOT NULL,
  page integer, locator text NOT NULL, text_content text NOT NULL, bbox double precision[], public boolean NOT NULL,
  CHECK(page IS NULL OR page > 0), CHECK(bbox IS NULL OR cardinality(bbox)=4)
);
CREATE INDEX evidence_search ON evidence_fragments USING gin(to_tsvector('simple',text_content));
CREATE TABLE material_links (
  id text PRIMARY KEY, material_id text NOT NULL REFERENCES materials(id), subject_type text NOT NULL, subject_id text NOT NULL,
  legal_entity_id text REFERENCES legal_entities(id), part_ids text[] NOT NULL DEFAULT '{}', basis text NOT NULL,
  confirmed boolean NOT NULL, valid_from date, valid_to date, payload jsonb NOT NULL
);
CREATE INDEX material_links_subject ON material_links(subject_type,subject_id);
CREATE TABLE legal_bases (
  id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id), kind text NOT NULL, status text NOT NULL,
  part_ids text[] NOT NULL, valid_from date, valid_to date, material_id text REFERENCES materials(id), evidence_ids text[] NOT NULL,
  payload jsonb NOT NULL
);
CREATE TABLE deadlines (
  id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id), kind text NOT NULL,
  date_value text, date_precision text NOT NULL, date_provenance text NOT NULL, timezone text,
  part_ids text[] NOT NULL, evidence_ids text[] NOT NULL, supersedes_id text, payload jsonb NOT NULL
);
CREATE TABLE geometries (
  id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id), part_id text REFERENCES project_parts(id),
  semantic_kind text NOT NULL, geom geometry(Geometry,4326) NOT NULL, original_crs text NOT NULL,
  source_id text NOT NULL REFERENCES sources(id), source_version_id text REFERENCES source_versions(id),
  accuracy text NOT NULL, relation text NOT NULL, method text NOT NULL, original jsonb, payload jsonb NOT NULL,
  CHECK(ST_IsValid(geom))
);
CREATE INDEX geometries_spatial ON geometries USING gist(geom);
CREATE TABLE events (
  id text PRIMARY KEY, dataset text NOT NULL, project_id text REFERENCES projects(id), company_id text REFERENCES companies(id),
  legal_entity_id text REFERENCES legal_entities(id), kind text NOT NULL, event_at text, event_precision text NOT NULL,
  event_provenance text NOT NULL, published_at text, observed_at timestamptz NOT NULL,
  resolves_event_id text, status text NOT NULL, part_ids text[] NOT NULL, material_ids text[] NOT NULL,
  evidence_ids text[] NOT NULL, court_case_number text, court_role text, court_instance text, court_outcome text,
  payload jsonb NOT NULL
);
CREATE INDEX events_chronology ON events(legal_entity_id,event_at);
CREATE TABLE law_versions (
  id text PRIMARY KEY, act_id text NOT NULL, title text NOT NULL, official_url text NOT NULL,
  valid_from date, valid_to date, version_established boolean NOT NULL, text_complete boolean NOT NULL,
  content_hash text NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE legal_chunks (
  id text PRIMARY KEY, law_version_id text NOT NULL REFERENCES law_versions(id), article text, paragraph text,
  page integer, anchor text, text_content text NOT NULL, topics text[] NOT NULL, embedding vector,
  payload jsonb NOT NULL
);
CREATE INDEX legal_chunks_fulltext ON legal_chunks USING gin(to_tsvector('simple',text_content));
CREATE TABLE jobs (
  id text PRIMARY KEY, dataset text NOT NULL, kind text NOT NULL, status text NOT NULL,
  idempotency_key text NOT NULL UNIQUE, subject_type text, subject_id text, source_id text REFERENCES sources(id),
  region_id text REFERENCES regions(id), input_version_ids text[] NOT NULL DEFAULT '{}', attempts integer NOT NULL,
  max_attempts integer NOT NULL, progress integer NOT NULL, stage text, error text,
  created_at timestamptz NOT NULL, started_at timestamptz, finished_at timestamptz, next_run_at timestamptz NOT NULL,
  cancel_requested boolean NOT NULL DEFAULT false, dependencies text[] NOT NULL DEFAULT '{}', cost_usd numeric,
  payload jsonb NOT NULL
);
CREATE INDEX jobs_pending ON jobs(status,next_run_at);
CREATE TABLE analysis_runs (
  id text PRIMARY KEY, job_id text NOT NULL REFERENCES jobs(id), idempotency_key text NOT NULL UNIQUE,
  subject_type text NOT NULL, subject_id text NOT NULL, input_version_ids text[] NOT NULL,
  rules_version text NOT NULL, runner_version text NOT NULL, model text NOT NULL, status text NOT NULL,
  stages jsonb NOT NULL DEFAULT '{}', report_id text, lease_until timestamptz, error jsonb,
  started_at timestamptz NOT NULL, finished_at timestamptz, payload jsonb NOT NULL
);
CREATE TABLE report_versions (
  id text PRIMARY KEY, dataset text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
  version integer NOT NULL, run_id text REFERENCES analysis_runs(id), input_version_ids text[] NOT NULL,
  input_key text NOT NULL, rules_version text NOT NULL, runner_version text NOT NULL,
  generated_at timestamptz NOT NULL, published_at timestamptz NOT NULL, observation_cutoff_at timestamptz NOT NULL,
  authored_fixture boolean NOT NULL, analysis_body jsonb, payload jsonb NOT NULL,
  UNIQUE(subject_type,subject_id,version), UNIQUE(subject_type,subject_id,input_key)
);
CREATE TABLE published_reports (
  subject_type text NOT NULL, subject_id text NOT NULL, report_id text NOT NULL REFERENCES report_versions(id),
  updated_at timestamptz NOT NULL, PRIMARY KEY(subject_type,subject_id)
);
CREATE TABLE risk_assessments (
  id text PRIMARY KEY, report_id text REFERENCES report_versions(id), project_id text NOT NULL REFERENCES projects(id),
  part_ids text[] NOT NULL, rules_version text NOT NULL, score integer NOT NULL CHECK(score BETWEEN 0 AND 100),
  zone text NOT NULL, calculated_at timestamptz NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE verified_risk_facts (
  id text PRIMARY KEY, dataset text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
  factor text NOT NULL, state text NOT NULL, verified_by text NOT NULL, criterion text NOT NULL,
  source_version_ids text[] NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE signals (
  id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id), status text NOT NULL,
  current_version_id text NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE signal_versions (
  id text PRIMARY KEY, signal_id text NOT NULL REFERENCES signals(id), version integer NOT NULL,
  report_version_id text REFERENCES report_versions(id), created_at timestamptz NOT NULL,
  payload jsonb NOT NULL, UNIQUE(signal_id,version)
);
CREATE TABLE signal_decisions (
  id text PRIMARY KEY, signal_id text NOT NULL REFERENCES signals(id), signal_version_id text NOT NULL REFERENCES signal_versions(id),
  action text NOT NULL, reason text NOT NULL CHECK(length(trim(reason)) > 0), actor_id text NOT NULL, actor_role text NOT NULL,
  created_at timestamptz NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE identity_candidates (
  id text PRIMARY KEY, dataset text NOT NULL, kind text NOT NULL, project_id text REFERENCES projects(id),
  candidate_project_id text REFERENCES projects(id), material_id text REFERENCES materials(id), status text NOT NULL,
  created_at timestamptz NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE audit_entries (
  id text PRIMARY KEY, dataset text NOT NULL, actor_id text NOT NULL, actor_role text NOT NULL,
  action text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, reason text NOT NULL,
  before_value jsonb, after_value jsonb, created_at timestamptz NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE entity_change_events (
  id bigserial PRIMARY KEY, dataset text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
  event_type text NOT NULL, input_version_ids text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL DEFAULT '{}'
);
CREATE FUNCTION reject_immutable_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Immutable history cannot be changed: %', TG_TABLE_NAME; END;
$$;
CREATE TRIGGER immutable_source_versions BEFORE UPDATE OR DELETE ON source_versions FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_material_versions BEFORE UPDATE OR DELETE ON material_versions FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE ON evidence_fragments FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_reports BEFORE UPDATE OR DELETE ON report_versions FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_signal_versions BEFORE UPDATE OR DELETE ON signal_versions FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_signal_decisions BEFORE UPDATE OR DELETE ON signal_decisions FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit_entries FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_law_versions BEFORE UPDATE OR DELETE ON law_versions FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE TRIGGER immutable_legal_chunks BEFORE UPDATE OR DELETE ON legal_chunks FOR EACH ROW EXECUTE FUNCTION reject_immutable_change();
CREATE INDEX jobs_subject_scope_idx ON jobs(dataset,subject_type,subject_id);
CREATE INDEX jobs_source_pending_idx ON jobs(source_id,status) WHERE status IN ('queued','running','waiting');
CREATE INDEX jobs_region_pending_idx ON jobs(region_id,status) WHERE status IN ('queued','running','waiting');
CREATE INDEX source_records_material_scope_idx ON source_records(material_id);
CREATE INDEX brand_relations_entity_scope_idx ON brand_relations(legal_entity_id,company_id);
