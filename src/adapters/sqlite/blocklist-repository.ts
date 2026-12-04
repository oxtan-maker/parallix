import type { SqliteDatabaseAdapter } from './database-adapter.js';
import type { AgentBlockEntry, AgentBlocklistRepository } from '../../application/ports/agent-blocklist.js';
import type { AgentBlockRoute } from '../../domain/agents.js';

type BlockRow = {
  agent: string;
  model: string;
  provider: string;
  blocked: number;
  until: string | null;
  reason: string | null;
};

function blockEntry(row: BlockRow): AgentBlockEntry {
  return {
    agent: row.agent,
    blocked: Boolean(row.blocked),
    until: row.until || undefined,
    reason: row.reason || undefined,
    ...(row.model ? { route: { model: row.model, provider: row.provider } } : {}),
  };
}

function blockScope(agent: string, route?: AgentBlockRoute) {
  if (!route) { return { sql: "agent = ? COLLATE NOCASE AND model = ''", params: [agent] }; }
  return { sql: 'route_family = ? COLLATE NOCASE AND model = ? AND provider = ?', params: [agent, ...routeColumns(route)] };
}

function routeColumns(route: AgentBlockRoute): readonly [string, string] {
  if (!route.model.trim() || !route.provider.trim()) { throw new Error('An exact AgentBlock requires a model and provider'); }
  return [route.model, route.provider];
}

function blockValues(entry: AgentBlockEntry) {
  return [entry.blocked ? 1 : 0, entry.until ?? null, entry.reason ?? null];
}

const blockColumns = 'COALESCE(route_family, agent) AS agent, model, provider, blocked, until, reason';
const allBlocks = `SELECT ${blockColumns} FROM agent_blocklist ORDER BY agent, model, provider`;
const updateBlock = 'DO UPDATE SET blocked = excluded.blocked, until = excluded.until, reason = excluded.reason, updated_at = excluded.updated_at';

/** Operator-local AgentBlock persistence in the existing SQLite blocklist. */
export class SqliteBlocklistRepository implements AgentBlocklistRepository {
  constructor(private readonly db: Pick<SqliteDatabaseAdapter, 'query' | 'execute'>) {}

  async findAll(): Promise<readonly AgentBlockEntry[]> {
    return (await this.db.query<BlockRow>(allBlocks)).map(blockEntry);
  }

  static readSnapshot(db: Pick<SqliteDatabaseAdapter, 'querySync'>): readonly AgentBlockEntry[] {
    return db.querySync<BlockRow>(allBlocks).map(blockEntry);
  }

  async findByAgent(agent: string, route?: AgentBlockRoute): Promise<AgentBlockEntry | undefined> {
    const scope = blockScope(agent, route);
    const [row] = await this.db.query<BlockRow>(
      `SELECT ${blockColumns} FROM agent_blocklist WHERE ${scope.sql} ORDER BY agent DESC LIMIT 1;`,
      scope.params,
    );
    return row && blockEntry(row);
  }

  async save(entry: AgentBlockEntry): Promise<void> {
    if (!entry.route) { return this.writeFamily(entry, true); }
    // Keep family names in the original primary key. Exact rows use an
    // opaque key there, while their unique index governs lookup and upsert.
    await this.db.execute(
      `INSERT INTO agent_blocklist (agent, route_family, model, provider, blocked, until, reason)
       VALUES ('route:' || lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?)
       ON CONFLICT(route_family COLLATE NOCASE, model, provider) WHERE route_family IS NOT NULL ${updateBlock};`,
      [entry.agent, ...routeColumns(entry.route), ...blockValues(entry)],
    );
  }

  /** Strict legacy import must fail if a checked row won a concurrent write. */
  async insertFamily(entry: AgentBlockEntry): Promise<void> {
    await this.writeFamily(entry, false);
  }

  private async writeFamily(entry: AgentBlockEntry, upsert: boolean): Promise<void> {
    const conflict = upsert ? `ON CONFLICT ${updateBlock} WHERE agent_blocklist.model = ''` : '';
    const changed = await this.db.execute(
      `INSERT INTO agent_blocklist (agent, blocked, until, reason) VALUES (?, ?, ?, ?) ${conflict};`,
      [entry.agent, ...blockValues(entry)],
    );
    if (upsert && changed !== 1) { throw new Error('Agent family key conflicts with an exact block key'); }
  }

  async deleteByAgent(agent: string, route?: AgentBlockRoute): Promise<void> {
    // Legacy imports may preserve mixed-case keys. Clear the same scope the Board reads.
    const scope = blockScope(agent, route);
    await this.db.execute(`DELETE FROM agent_blocklist WHERE ${scope.sql};`, scope.params);
  }

  async clear(): Promise<void> {
    await this.db.execute('DELETE FROM agent_blocklist;');
  }
}
