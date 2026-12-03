-- Preserve sessions established by 0049 while replacing their separate route fields.
ALTER TABLE session_markers ADD COLUMN route_key TEXT;

UPDATE session_markers
SET route_key = sha256(json_array(route_runner, route_model, route_provider))
WHERE route_runner IS NOT NULL OR route_model IS NOT NULL OR route_provider IS NOT NULL;

ALTER TABLE session_markers DROP COLUMN route_runner;
ALTER TABLE session_markers DROP COLUMN route_model;
ALTER TABLE session_markers DROP COLUMN route_provider;
