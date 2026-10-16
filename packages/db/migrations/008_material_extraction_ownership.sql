-- A private original and its public successor own independent immutable extractions.
-- Keep the source-version index prefix used by report and image readers.
ALTER TABLE material_versions
  DROP CONSTRAINT material_versions_source_version_id_extraction_version_key,
  ADD CONSTRAINT material_versions_source_extraction_material_key
    UNIQUE (source_version_id, extraction_version, material_id);
