import net from 'node:net';
import { once } from 'node:events';

/**
 * The observer opens this private socket after the launch wrappers are ready.
 * The request is the connection itself. The two half-closes delimit the grant
 * and dispatch outcome, independently of stdout, stderr and the agent's prompt.
 */
export async function openProviderDispatchChannel(address: string, grant: () => Promise<string | null>,
  onStart: () => void, launchSignal?: AbortSignal) {
  let connection: net.Socket | undefined;
  let drained: Promise<void> | undefined;
  let outcome: 'started' | 'refused' | undefined;
  let startFailure: { error: unknown } | undefined;
  const failed = new AbortController();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    if (connection) { socket.destroy(); return; }
    connection = socket;
    socket.setEncoding('utf8');
    let report = '';
    socket.on('error', () => { /* Close also settles a broken connection. */ });
    socket.on('data', chunk => {
      report = (report + chunk).slice(0, 8);
    });
    socket.on('end', () => {
      if (report === 'started' || report === 'refused') { outcome = report; }
      if (outcome === 'started') {
        try { onStart(); }
        catch (error) { startFailure = { error }; failed.abort(); }
      }
    });
    drained = new Promise(resolve => socket.once('close', () => resolve()));
    void grant().then(key => socket.end(JSON.stringify({ key })), () => socket.end());
  });
  try {
    const listening = once(server, 'listening');
    server.listen(address);
    await listening;
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    stopSignal: launchSignal ? AbortSignal.any([launchSignal, failed.signal]) : failed.signal,
    get startFailure() { return startFailure; },
    async outcome() { await drained; return outcome; },
    close() { connection?.destroy(); server.close(); },
  };
}

/** A wrapper exit alone supplies no evidence that the checked command started. */
export function withUnconfirmedStartError<T extends { status: number | null; error: unknown }>(result: T): T {
  if (result.error) { return result; }
  const code = result.status === 127 ? 'ENOENT' : result.status === 126 ? 'EACCES' : undefined;
  const error = Object.assign(new Error(`Launcher exited without confirming startup (status ${result.status})`), { code });
  return { ...result, error };
}
