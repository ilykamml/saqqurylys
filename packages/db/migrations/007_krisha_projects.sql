-- Install the native project catalogue in initialized databases without reseeding or changing existing source permissions.
INSERT INTO sources(id, adapter_id, name, base_url, transport, enabled, discovery_enabled, access_state, rights, "authorization", payload)
SELECT 'krisha-projects', 'krisha-projects', 'Krisha.kz — каталог новостроек', 'https://krisha.kz', 'http', true, true, 'not_checked',
  'Открытый доступ без ключа не означает лицензию на сайт или фотографии. Оригиналы и изображения сохраняются отдельно; публикуются только ограниченные фактические сведения с указанием Krisha.kz. Рекламные заявления и отметка площадки о документах не являются самостоятельной юридической проверкой.',
  'none',
  jsonb_build_object(
    'id', 'krisha-projects', 'adapterId', 'krisha-projects', 'name', 'Krisha.kz — каталог новостроек',
    'baseUrl', 'https://krisha.kz', 'transport', 'http', 'authorization', 'none',
    'enabled', true, 'discoveryEnabled', true, 'access', 'not_checked', 'accessReason', NULL,
    'rights', 'Открытый доступ без ключа не означает лицензию на сайт или фотографии. Оригиналы и изображения сохраняются отдельно; публикуются только ограниченные фактические сведения с указанием Krisha.kz. Рекламные заявления и отметка площадки о документах не являются самостоятельной юридической проверкой.',
    'lastAttemptAt', NULL, 'lastSuccessAt', NULL, 'lastError', NULL,
    'schedule', '{"intervalHours":24,"analysisHour":1,"timezone":"Asia/Almaty","concurrency":1,"minDelayMs":1000,"maxRequestsPerRun":20}'::jsonb,
    'config', '{"automatedCollection":true,"aiUse":true,"publicDisplay":false,"publicFacts":true,"searchable":true,"collectionScope":"project","targetRequirements":"project","maxTargetsPerRun":5}'::jsonb,
    'coverage', '[]'::jsonb, 'recordsCount', 0, 'versionsCount', 0
  )
WHERE EXISTS (SELECT 1 FROM regions WHERE kind = 'city')
ON CONFLICT (id) DO NOTHING;

-- City names, not a curated complex/developer list or guessed URL, drive the native discovery protocol.
INSERT INTO source_region_coverage(source_id, region_id, supported, external_ids, note)
SELECT 'krisha-projects', id, true, '{}'::jsonb,
  'Город разрешается по названию через публичный каталог Krisha.kz; наличие конкретного ЖК не гарантируется.'
FROM regions
WHERE kind = 'city' AND EXISTS (SELECT 1 FROM sources WHERE id = 'krisha-projects')
ON CONFLICT (source_id, region_id) DO NOTHING;

-- Keep payload and relational coverage consistent, retaining any explicitly disabled coverage.
UPDATE sources
SET payload = jsonb_set(payload, '{coverage}', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('regionId', region_id, 'supported', supported, 'externalIds', external_ids, 'note', note) ORDER BY region_id)
      FROM source_region_coverage WHERE source_id = 'krisha-projects'
    ), '[]'::jsonb)),
    updated_at = now()
WHERE id = 'krisha-projects';
