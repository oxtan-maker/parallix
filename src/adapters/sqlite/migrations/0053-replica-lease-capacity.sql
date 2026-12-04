-- Keep the overall limit and the replica limit independent on new leases.
ALTER TABLE custom_agent_leases ADD COLUMN replica_capacity INTEGER;
-- Preserve the bound used by leases written by the previous schema.
UPDATE custom_agent_leases SET replica_capacity = capacity WHERE replica_id IS NOT NULL;
