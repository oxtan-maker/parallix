-- Keep the latest stored decision for each exact route. Break timestamp ties
-- with insertion order. Family-wide rows retain their legacy keys.
DELETE FROM agent_blocklist
WHERE rowid IN (
  SELECT block_row FROM (
    SELECT rowid AS block_row, row_number() OVER (
      PARTITION BY route_family COLLATE NOCASE, model, provider
      ORDER BY updated_at DESC, rowid DESC
    ) AS route_rank
    FROM agent_blocklist WHERE route_family IS NOT NULL
  ) WHERE route_rank > 1
);

DROP INDEX agent_blocklist_route;
CREATE UNIQUE INDEX agent_blocklist_route
  ON agent_blocklist (route_family COLLATE NOCASE, model, provider) WHERE route_family IS NOT NULL;
