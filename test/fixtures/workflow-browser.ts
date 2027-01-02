import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium, type Page } from 'playwright-core';
import type { Scenario } from './workflow-scenario.js';

/** The real web host on a loopback port, for journeys that read its API without a browser. */
export async function withBoardHost(scenario: Scenario, exercise: (url: string) => Promise<void>) {
  await runBoard(scenario, async url => { await exercise(url); });
}

export async function withBoard(scenario: Scenario, exercise: (page: Page) => Promise<void>) {
  await runBoard(scenario, async url => {
    const browser = await chromium.launch({ executablePath: process.env.PARALLIX_CHROMIUM ?? '/usr/bin/chromium', headless: true, timeout: 30_000 });
    try {
      const page = await browser.newPage({ viewport: {width: 1600, height: 900}, serviceWorkers: 'block' });
      const outside: string[] = [];
      const origin = new URL(url).origin;
      await page.context().route('**/*', route => {
        const target = new URL(route.request().url()).origin;
        if (target === origin) { return route.continue(); }
        outside.push(target);
        return route.abort();
      });
      await page.context().routeWebSocket('**/*', socket => {
        outside.push(new URL(socket.url()).origin);
        return socket.close();
      });
      page.setDefaultTimeout(5000);
      await page.goto(url);
      await exercise(page);
      assert.deepEqual(outside, [], 'Unexpected browser connections');
    } finally { await browser.close(); }
  });
}

export async function submitBoardCommand(page: Page, body: unknown, csrf = true) {
  return page.evaluate(async ({ body, csrf }) => {
    const token = document.querySelector<HTMLMetaElement>('meta[name="px-csrf"]')!.content;
    const response = await fetch('/api/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(csrf ? { 'x-px-csrf': token } : {}) },
      body: JSON.stringify(body),
    });
    return { code: response.status, result: await response.json() };
  }, { body, csrf });
}

async function runBoard({ repoRoot, worker }: Scenario, exercise: (url: string) => Promise<void>) {
  const server = fork(worker.entry, ['web', '--port', '0'], {
    cwd: repoRoot, env: worker.env, execArgv: [], silent: true,
  });
  const closed = once(server, 'close');
  let output = '';
  server.stderr!.on('data', chunk => { output += chunk; });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Web host timed out: ' + output)), 6000);
      closed.then(() => { clearTimeout(timer); reject(new Error(output)); }, reject);
      server.stdout!.on('data', chunk => {
        output += chunk;
        const address = output.match(/http:\/\/127\.0\.0\.1:\d+\//);
        if (address) { clearTimeout(timer); resolve(address[0]); }
      });
    });
    await exercise(url);
  } finally {
    server.kill('SIGTERM');
    const timer = setTimeout(() => server.kill('SIGKILL'), 3000);
    try { assert.deepEqual(await closed, [0, null], output); } finally { clearTimeout(timer); }
  }
}
