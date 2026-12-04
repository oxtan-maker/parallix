import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { isSea } from 'node:sea';
import { DEEPINFRA_API_KEY } from '../config/deepinfra-environment.js';
import type { CliInvocation } from './cli-invocation.js';

/** Carry a child's actual cancellation signal across wrappers with numeric-only exit status. */
export function observeWrappedTermination(launch: { command: string; args: string[] }, temporaryRoot = os.tmpdir(),
  confirmStart = false, observer?: CliInvocation) {
  // Unix socket addresses have a much smaller limit than filesystem paths.
  const socketPathTooLong = Buffer.byteLength(path.join(temporaryRoot, 'px-process-exit-XXXXXX', 'dispatch.sock')) > 103;
  const root = confirmStart && process.platform !== 'win32' && socketPathTooLong ? '/tmp' : temporaryRoot;
  let directory: string;
  try { directory = fs.mkdtempSync(path.join(root, 'px-process-exit-')); }
  catch (error) {
    if (confirmStart) { throw error; }
    return null;
  }
  const report = path.join(directory, 'signal');
  const dispatchAddress = confirmStart ? process.platform === 'win32'
    ? `\\\\.\\pipe\\${path.basename(directory)}` : path.join(directory, 'dispatch.sock') : null;
  const invocation = observer ?? {
    command: process.execPath,
    args: isSea() ? ['--process-exit-observer'] : ['--input-type=module', '-e', OBSERVER_PROGRAM, '--'],
  };
  return {
    launch: { command: invocation.command,
      args: [...invocation.args, report, dispatchAddress ?? 'exit', launch.command, ...launch.args] },
    dispatchAddress,
    finish(status: number | null = null): NodeJS.Signals | null {
      try {
        const signal = fs.readFileSync(report, 'utf8');
        return (signal === 'SIGINT' || signal === 'SIGTERM') && status === 128 + os.constants.signals[signal] ? signal : null;
      } catch { return null; }
      finally { try { fs.rmSync(directory, { recursive: true, force: true }); } catch {} }
    },
  };
}

/** Observe the child directly while leaving its streams and wrapper exit status intact. */
export function runProcessExitObserver(report: string, mode: string, command: string, args: string[], canDispatch?: () => boolean): Promise<number> {
  return observeDispatch(report, mode, command, args, childProcess.spawn, fs, os.constants.signals, net.createConnection, DEEPINFRA_API_KEY, canDispatch);
}

// Keep this function self-contained. The normal Node launcher runs it directly
// without loading the CLI or inheriting a source loader from the parent.
function observeDispatch(report: string, mode: string, command: string, args: string[], spawnChild: typeof childProcess.spawn,
  files: Pick<typeof fs, 'writeFileSync' | 'renameSync'>, signals: typeof os.constants.signals,
  connect: typeof net.createConnection, credential: string, canDispatch?: () => boolean): Promise<number> {
  const environment = { ...process.env };
  if (mode === 'exit') { return canDispatch ? Promise.resolve(125) : observe(environment); }
  return new Promise(resolve => {
    const socket = connect({ path: mode, allowHalfOpen: true });
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { response += chunk; });
    socket.on('error', () => { if (!socket.readableEnded) { resolve(125); } });
    socket.once('end', () => {
      if (!response) { socket.end(); resolve(125); return; }
      const { key } = JSON.parse(response) as { key: string | null };
      const reported = new Promise<void>(closed => socket.once('close', () => closed()));
      if (canDispatch && (key === null || !canDispatch())) {
        socket.end('refused');
        resolve(reported.then(() => 125));
        return;
      }
      const result = observe(key === null ? environment : { ...environment, [credential]: key }, socket);
      resolve(result.then(async status => { await reported; return status; }));
    });
  });

  function observe(env: NodeJS.ProcessEnv, startReport?: net.Socket): Promise<number> {
    return new Promise(resolve => {
      const child = spawnChild(command, args, { stdio: 'inherit', env });
      const handlers = {
        SIGINT() { child.kill('SIGINT'); },
        SIGTERM() { child.kill('SIGTERM'); },
      };
      process.on('SIGINT', handlers.SIGINT);
      process.on('SIGTERM', handlers.SIGTERM);
      child.once('spawn', () => { startReport?.end('started'); });
      child.once('close', (status, signal) => {
        process.off('SIGINT', handlers.SIGINT);
        process.off('SIGTERM', handlers.SIGTERM);
        try {
          const pending = `${report}.tmp`;
          files.writeFileSync(pending, signal ?? '', { flag: 'wx' });
          files.renameSync(pending, report);
        } catch { /* The wrapper may have already stopped. */ }
        resolve(status ?? (signal ? 128 + signals[signal] : 1));
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        startReport?.end();
        console.error(error.message);
        resolve(error.code === 'ENOENT' ? 127 : 126);
      });
    });
  }
}

const OBSERVER_PROGRAM = `
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import fs from 'node:fs';
import { constants } from 'node:os';
const [, report, mode, command, ...args] = process.argv;
process.exitCode = await (${observeDispatch.toString()})(report, mode, command, args, spawn, fs, constants.signals, createConnection, ${JSON.stringify(DEEPINFRA_API_KEY)});
`;
