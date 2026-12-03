import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { normalizeTypeScriptCoverage } from '../../../../src/adapters/verification/type-only-coverage.js';

test('coverage omits erased declarations but keeps mixed modules and runtime imports', () => {
  const root = path.resolve('virtual-coverage-root');
  // The real compiler contract is exercised in type-only-coverage.integration.test.ts.
  const fixtures = new Map([
    ['ports.ts', { source: 'export interface Port { run(): void }', emitted: 'export {};\n' }],
    ['types.ts', { source: 'type Id = string;', emitted: '\n' }],
    ['mixed.ts', { source: 'export interface Port {}\nexport const count = 0;', emitted: 'export const count = 0;\n' }],
    ['side-effect.ts', { source: 'import "./mixed.js";', emitted: 'import "./mixed.js";\n' }],
    ['enum.ts', { source: 'export enum State { Active, Done }', emitted: 'export var State;\n(function (State) {})(State || (State = {}));\n' }],
  ]);
  const reads: string[] = [];
  const emissions: string[] = [];
  const files = [...fixtures.keys(), 'missing.ts', '../outside.ts', 'runtime.js'];
  const record = (file: string) => `SF:${file}\nDA:1,0\nLF:1\nLH:0\nend_of_record\n`;
  const result = normalizeTypeScriptCoverage(files.map(record).join(''), root, {
    readSource(file) {
      assert.equal(path.dirname(file), root, 'never read outside the coverage root');
      const name = path.basename(file);
      reads.push(name);
      return fixtures.get(name)?.source;
    },
    emitsRuntimeCode(source, file) {
      const name = path.basename(file);
      const fixture = fixtures.get(name);
      assert.ok(fixture, 'only existing TypeScript sources are compiled');
      assert.equal(source, fixture.source);
      emissions.push(name);
      const emitted = fixture.emitted.trim();
      return emitted !== '' && emitted !== 'export {};';
    },
  });
  const expected = files.filter(file => file !== 'ports.ts' && file !== 'types.ts').map(record).join('');
  assert.equal(result, '\n' + expected.replace('SF:mixed.ts\nDA:1,0\nLF:1', 'SF:mixed.ts\nLF:0'));
  assert.deepEqual(reads, [...fixtures.keys(), 'missing.ts']);
  assert.deepEqual(emissions, ['ports.ts', 'types.ts', 'enum.ts']);
});

test('native LCOV omits comments and local exports while preserving uncovered runtime lines', () => {
  const root = path.resolve('virtual-coverage-root');
  const source = [
    '/** header',
    ' * documentation */',
    '',
    'const count = 1; // runtime with trailing comment',
    'export { count };',
    'export { other } from "./other.js";',
    'import "./side-effect.js";',
    'const message = `first',
    'second`; ',
    '// trailing comment',
  ].join('\n');
  const record = (file: string) => `SF:${file}\n${Array.from({ length: 10 }, (_, i) => `DA:${i + 1},${i === 3 ? 2 : 0}`).join('\n')}\nLF:10\nLH:1\nend_of_record\n`;
  const untouched = ['missing.ts', '../outside.ts', 'runtime.js'].map(record).join('');
  const result = normalizeTypeScriptCoverage(record('mixed.ts') + untouched, root, {
    readSource(file) {
      assert.equal(path.dirname(file), root);
      return path.basename(file) === 'mixed.ts' ? source : undefined;
    },
  });
  assert.equal(result, 'SF:mixed.ts\nDA:4,2\nDA:6,0\nDA:7,0\nDA:8,0\nDA:9,0\nLF:5\nLH:1\nend_of_record\n' + untouched);
  assert.equal(normalizeTypeScriptCoverage('', root), '');
});

test('mixed-module LCOV omits erased type syntax and retains runtime expressions (TASK-2801)', () => {
  const root = path.resolve('virtual-coverage-root');
  const source = [
    'import type { Mission } from "./mission.js";',
    'export type { Mission } from "./mission.js";',
    'interface Options {',
    '  mission?: Mission;',
    '}',
    'type Id = string;',
    'export function status(options: {',
    '  mission?: Mission;',
    '  repositoryId?: string;',
    '}) {',
    '  return options.mission;',
    '}',
    'export enum State { Active, Done }',
    'import "./side-effect.js";',
    'export { value } from "./runtime.js";',
  ].join('\n');
  const record = `SF:mixed.ts\n${source.split('\n').map((_, i) => `DA:${i + 1},0`).join('\n')}\nLF:15\nLH:0\nend_of_record\n`;
  assert.equal(normalizeTypeScriptCoverage(record, root, { readSource: () => source }),
    'SF:mixed.ts\nDA:7,0\nDA:10,0\nDA:11,0\nDA:12,0\nDA:13,0\nDA:14,0\nDA:15,0\nLF:7\nLH:0\nend_of_record\n');
});
