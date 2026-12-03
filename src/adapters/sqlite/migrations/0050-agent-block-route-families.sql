-- Keep the existing primary key for family rows and index exact routes separately.
ALTER TABLE agent_blocklist ADD COLUMN route_family TEXT;

-- The earlier 0049 revision stored the family directly in exact rows' agent column.
UPDATE agent_blocklist SET route_family = agent WHERE model <> '';

CREATE UNIQUE INDEX agent_blocklist_route
  ON agent_blocklist (route_family, model, provider) WHERE route_family IS NOT NULL;
