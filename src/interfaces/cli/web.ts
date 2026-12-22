/**
 * web.ts — the `px web` command: start the loopback-only local web host.
 *
 * The host runs in this process (ADR 0054). The command only binds, prints
 * the actual loopback URL, and shuts the host down on SIGINT/SIGTERM. It
 * passes the composed board capabilities through to the host.
 */

import * as fmt from '../../application/presentation/cli-format.js';
import type { BoardProjection } from '../../application/projections/board.js';
import type { BoardWakeSource } from '../../application/projections/board-subscription.js';
import type {
  BoardCommandDispatcher,
  BoardProgressSink,
} from '../../application/controller/board-command.js';
import { createWebHost, type ClearAgentRuntimeBlock, type WebAssets, type WebHostInfo, type WebMissionTerminal, type WebProviderExecution } from '../web/host.js';
import type { LoopbackLiteral } from '../web/security.js';

/** Services the web command closes when the host stops. */
export interface WebBoardSource {
  /**
   * The guarded board command dispatcher the mutation route dispatches
   * through; absent or `null` when the source has no Mission authority.
   */
  readonly commandDispatcher?: BoardCommandDispatcher | null;
  /** Clears one persisted block in operator state at the requested scope. */
  readonly clearAgentRuntimeBlock?: ClearAgentRuntimeBlock;
  /** The application's mission terminal capability, read-only part. */
  readonly missionTerminal?: WebMissionTerminal;
  /** Read-only provider execution snapshot for same-host samplers. */
  readonly providerExecution?: WebProviderExecution;
  /** Releases the services behind the source; runs when the host shuts down. */
  readonly close: () => Promise<void>;
}

export interface WebCliOptions {
  host?: LoopbackLiteral;
  port?: number;
  /** Integrity-verified packaged browser assets, resolved by composition. */
  assets?: WebAssets;
  /** The existing observer-backed board build and its durable wake signal. */
  boardRead?: { buildProjection: () => Promise<BoardProjection>; changeSignal: BoardWakeSource };
  /**
   * Composition seam: receives the host's progress sink so command-boundary
   * progress lands on the SSE stream. The callback starts the shared read
   * once the backing store is ready.
   */
  createBoardSource?: (_progress: BoardProgressSink, _prepareProjection: () => void) => Promise<WebBoardSource>;
  /** Stop seam; tests resolve it directly instead of signalling the process. */
  waitForStop?: () => Promise<void>;
}

export function parseWebCliRequest(args: string[]): WebCliOptions {
  const options: WebCliOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--host') {
      const value = args[i + 1];
      if (value === undefined) { throw new Error('--host requires a value (127.0.0.1 or ::1)'); }
      options.host = value as LoopbackLiteral;
      i += 1;
    } else if (arg === '--port') {
      const value = args[i + 1];
      if (value === undefined) { throw new Error('--port requires a value'); }
      options.port = Number(value);
      i += 1;
    } else {
      throw new Error(`Unknown web option: ${arg} (supported: --host, --port)`);
    }
  }
  return options;
}

export async function runWebCommand(args: string[] = [], cli: WebCliOptions = {}): Promise<WebHostInfo> {
  const log = fmt.log.plain;
  if (!cli.assets) {
    throw new Error('web command requires loaded web assets (wired by composition)');
  }
  const options = parseWebCliRequest(args);
  // Command services need the host's progress sink. The read observer can
  // populate the shared projection while composition finishes those services.
  let source: WebBoardSource | null = null;
  const host = createWebHost({
    ...options,
    assets: cli.assets,
    buildProjection: cli.boardRead?.buildProjection,
    commandDispatcher: cli.createBoardSource
      ? () => (source === null ? null : source.commandDispatcher ?? null)
      : undefined,
    clearAgentRuntimeBlock: () => source?.clearAgentRuntimeBlock,
    missionTerminal: cli.createBoardSource
      ? () => source?.missionTerminal ?? null
      : undefined,
    changeSignal: () => cli.boardRead?.changeSignal ?? null,
    providerExecution: cli.createBoardSource
      ? () => source?.providerExecution ?? null
      : undefined,
  });
  try {
    if (cli.createBoardSource) {
      source = await cli.createBoardSource(host.progress, host.prepareProjection);
    }
    const info = await host.start();
    log(`[web] loopback-only host listening on ${info.origin}/ (Ctrl+C to stop)`);
    const stopped: Promise<void> = cli.waitForStop
      ? cli.waitForStop()
      : new Promise<void>(resolve => {
        const stop = (): void => {
          process.removeListener('SIGINT', stop);
          process.removeListener('SIGTERM', stop);
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    await stopped;
    await host.close();
    log('[web] host stopped');
    return info;
  } finally {
    try { await host.close(); } finally { await source?.close(); }
  }
}
