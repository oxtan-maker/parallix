import type { ProcessIdentity } from './process-identity.js';

export interface ReplicaCapacity {
  readonly id: string;
  readonly capacity: number;
  /** Serving model this replica exposes; the logical->serving binding for stickiness. */
  readonly model?: string;
  /** Provider qualifier for the serving model when the replica pins one. */
  readonly provider?: string;
}

/** Outcome of a successful acquisition: the lease id plus the replica it landed on. */
export interface CustomLeaseAcquisition {
  readonly leaseId: string;
  /** The replica the lease was placed on; null when no pool was offered. */
  readonly replica: ReplicaCapacity | null;
}

/** Shared admission persistence; contains no mission, credential or session state. */
export interface CustomAgentLeaseRepository {
  acquire(_repositoryRoot: string, _capacity: number, _launcher: ProcessIdentity, _pool?: readonly ReplicaCapacity[]): Promise<CustomLeaseAcquisition | null>;
  bindChild(_leaseId: string, _child: ProcessIdentity): void;
  release(_leaseId: string): void;
}

export type ServingReplica = ReplicaCapacity & { readonly model: string };

export interface CustomCapacityReservation {
  /** The serving replica this reservation holds; absent when no pool was offered. */
  readonly replica?: ServingReplica;
  readonly replicaPool?: readonly ServingReplica[];
  bindChild(_pid: number | undefined): void;
  release(): void;
}
