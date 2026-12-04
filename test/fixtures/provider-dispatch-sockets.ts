import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { duplexPair } from 'node:stream';
import type { MockTracker } from 'node:test';
import assert from 'node:assert/strict';

/** In-process half-closed transport for the launch observer and supervisor. */
export function mockProviderDispatchSockets(mock: MockTracker, onGrantReceived?: () => void) {
  const listeners = new Map<string, (socket: net.Socket) => void>();
  mock.method(net, 'createServer', (_options: net.ServerOpts, accept: (socket: net.Socket) => void) => {
    let address: string;
    return Object.assign(new EventEmitter(), {
      listen(this: EventEmitter, socketPath: string) {
        address = socketPath;
        listeners.set(address, accept);
        queueMicrotask(() => this.emit('listening'));
      },
      close() { listeners.delete(address); },
    });
  });
  mock.method(net, 'createConnection', ({ path }: { path: string }) => {
    const accept = listeners.get(path);
    assert.ok(accept, 'the dispatch listener must be ready before starting the wrapper');
    const [client, server] = duplexPair();
    if (onGrantReceived) {
      let granted = false;
      client.on('data', () => { granted = true; });
      client.on('end', () => { if (granted) { onGrantReceived(); } });
    }
    queueMicrotask(() => accept(server as unknown as net.Socket));
    return client;
  });
}

export async function requestProviderDispatch(args: string[]) {
  const report = args.find(arg => path.basename(arg) === 'signal' && path.basename(path.dirname(arg)).startsWith('px-process-exit-'));
  assert.ok(report);
  const socket = net.createConnection({ path: args[args.indexOf(report) + 1], allowHalfOpen: true });
  return new Promise<{ key: string | null; reply: (_started: boolean) => void } | null>((resolve, reject) => {
    let grant = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { grant += chunk; });
    socket.on('error', reject);
    socket.once('end', () => {
      if (!grant) { socket.end(); resolve(null); return; }
      resolve({ key: JSON.parse(grant).key, reply: started => socket.end(started ? 'started' : '') });
    });
  });
}
