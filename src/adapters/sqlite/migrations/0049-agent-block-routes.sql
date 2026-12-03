ALTER TABLE agent_blocklist ADD COLUMN model TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_blocklist ADD COLUMN provider TEXT NOT NULL DEFAULT ''
  CHECK ((model = '' AND provider = '') OR (length(trim(model)) > 0 AND length(trim(provider)) > 0));
