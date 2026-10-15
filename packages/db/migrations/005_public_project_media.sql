-- Public gallery images do not grant access to a source's raw API response.
-- Native Homeportal records explicitly retain rawPublicDisplay=false.
UPDATE sources
SET payload = jsonb_set(payload, '{config,publicDisplay}', 'true'::jsonb, true),
    updated_at = now()
WHERE adapter_id IN ('homeportal-search', 'homeportal-detail');

-- Only target-scoped programmatically extracted facts are published.
-- Telegram original text, media and AI use remain separately restricted.
UPDATE sources
SET payload = jsonb_set(payload, '{config,publicFacts}', 'true'::jsonb, true),
    updated_at = now()
WHERE adapter_id = 'telegram-web';
