-- Ad privacy review is not a project-photo relevance or beauty assessment.
ALTER TABLE image_reviews DROP CONSTRAINT image_reviews_check;
ALTER TABLE image_reviews ADD CONSTRAINT image_reviews_check CHECK (
  status <> 'completed' OR CASE WHEN policy_version = 'native-ad-preview-1' THEN
    result IS NOT NULL
    AND (jsonb_typeof(result #> '{verdict,safeForPublicAdPreview}') = 'boolean') IS TRUE
    AND relevance IS NULL AND category IS NULL AND beauty_score IS NULL AND confidence IS NULL
  ELSE
    result IS NOT NULL AND relevance IS NOT NULL AND category IS NOT NULL
    AND beauty_score IS NOT NULL AND confidence IS NOT NULL
  END
);
