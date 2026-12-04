/** Identity of a Linux mount as seen from the observer's mount namespace. */
export interface LinuxMount {
  id: string;
  root: string;
  target: string;
  device: string;
  type: string;
  options: string[];
}

export interface ScratchMountObservation {
  readonly pathOpenFlag: number;
  readonly descriptorMountId: (_fd: number) => string | undefined;
  readonly readMounts: () => LinuxMount[];
  readonly device: (_dev: bigint) => string;
}

export interface FileUseObservation {
  readonly active: ReadonlyMap<string, string>;
  readonly complete: boolean;
}

export type ObserveFileUse = (_identities: ReadonlySet<string>) => FileUseObservation;
