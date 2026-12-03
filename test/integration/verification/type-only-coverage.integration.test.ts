import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeTypeScriptCoverage } from '../../../src/adapters/verification/type-only-coverage.js';

for (const kind of ['type-only', 'runtime'] as const) {
test(`coverage normalization preserves the real TypeScript emit contract for ${kind} sources`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'type-only-coverage-'));
  try {
    const sources: Record<string, string> = kind === 'type-only' ? {
      'ports.ts': 'export interface Port { run(): void }\nexport type Id = string;',
      'types.ts': 'type Id = string;',
      'ambient.ts': 'export declare function fn(): void;\nexport declare class Value {}\nexport declare const value: string;',
    } : {
      'mixed.ts': 'export interface Port { run(): void }\nexport const count = 0;',
      'side-effect.ts': 'import "./mixed.js";',
      'enum.ts': 'export enum State { Active, Done }',
      'function.ts': 'export function run(): void {}',
      'class.ts': 'export class Value {}',
    };
    for (const [file, source] of Object.entries(sources)) { fs.writeFileSync(path.join(root, file), source); }
    const records = [...Object.keys(sources), 'missing.ts'].map(file => {
      const source = sources[file] ?? '';
      const lines = source.split('\n').map((_, index) => `DA:${index + 1},0`);
      return `SF:${file}\n${lines.join('\n')}\nLF:${lines.length}\nLH:0\nend_of_record\n`;
    }).join('');
    const result = normalizeTypeScriptCoverage(records, root);
    if (kind === 'type-only') {
      assert.doesNotMatch(result, /SF:ports.ts/);
      assert.doesNotMatch(result, /SF:types.ts/);
      assert.doesNotMatch(result, /SF:ambient.ts/);
    }
    for (const file of kind === 'runtime' ? [...Object.keys(sources), 'missing.ts'] : ['missing.ts']) {
      const line = file === 'mixed.ts' ? 2 : 1;
      assert.ok(result.includes(`SF:${file}\nDA:${line},0`), `uncovered runtime code must remain: ${file}`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
}
