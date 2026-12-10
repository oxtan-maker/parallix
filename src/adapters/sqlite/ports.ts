/** SQLite-private migration mechanics. */

/** A record of an applied migration in the ledger. */
export interface MigrationLedgerEntry {
  readonly id: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export interface MigrationLedgerRepository {
  findAll(): Promise<readonly MigrationLedgerEntry[]>;
  findById(_id: string): Promise<MigrationLedgerEntry | undefined>;
}
