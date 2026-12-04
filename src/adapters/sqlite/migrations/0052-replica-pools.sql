-- Replica-aware admission: optional replica resource identity on leases.
ALTER TABLE custom_agent_leases ADD COLUMN replica_id TEXT;
CREATE INDEX IF NOT EXISTS custom_agent_leases_replica ON custom_agent_leases(replica_id, resource);