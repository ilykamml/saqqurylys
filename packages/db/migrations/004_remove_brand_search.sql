-- Keep historical provenance, but never crawl an unrelated preset developer for a target.
UPDATE sources
SET enabled = false,
    discovery_enabled = false,
    payload = payload || jsonb_build_object(
      'enabled', false,
      'discoveryEnabled', false,
      'config', (COALESCE(payload->'config', '{}'::jsonb) - 'domains' - 'confirmedDomains' - 'seedUrls')
        || '{"searchable":false,"automatedCollection":false}'::jsonb),
    updated_at = now()
WHERE adapter_id IN ('developer-bi', 'developer-bazis', 'developer-rams', 'developer-sensata');

UPDATE jobs
SET status = 'cancelled',
    cancel_requested = true,
    finished_at = now(),
    payload = payload || jsonb_build_object(
      'status', 'cancelled', 'cancelRequested', true, 'finishedAt', now(),
      'stage', 'Отключён поиск по заранее выбранным застройщикам'),
    stage = 'Отключён поиск по заранее выбранным застройщикам'
WHERE source_id IN (
  SELECT id FROM sources
  WHERE adapter_id IN ('developer-bi', 'developer-bazis', 'developer-rams', 'developer-sensata')
) AND status IN ('queued', 'waiting', 'running');
