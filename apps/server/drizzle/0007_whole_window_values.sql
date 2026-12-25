-- The sum of each minute's p95, average, unique count or error rate means nothing: those monitors
-- compare the value of their whole window.
UPDATE "monitors"
SET "config" = jsonb_set("config", '{aggregation}', '"overall"')
WHERE "type" IN ('log', 'apm', 'event')
  AND "config"->>'aggregation' = 'sum'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof("config"->'queries') = 'array' THEN "config"->'queries' ELSE '[]'::jsonb END) AS q
    WHERE coalesce(q->'measure'->>'agg', 'count') NOT IN ('count', 'sum', 'min', 'max')
  );
