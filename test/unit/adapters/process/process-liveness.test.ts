import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLinuxMounts } from '../../../../src/adapters/process/bulk-storage.js';
import { observeFileUse } from '../../../../src/adapters/process/process-liveness.js';

const procMount = '12 1 0:4 / /proc rw,nosuid shared:5 - proc proc rw,hidepid=off';
const task = '/proc/1/task/1';
const thread = '/proc/1/task/42';
const mappedIdentity = '259:74500:9007199254740993';
const mappedFile = '1000-2000 r--s 00000000 103:12304 9007199254740993 /another/name (deleted)\n';
const anonymous = '2000-3000 rw-p 00000000 00:00 0\n';

function stat(state: string, start = '100') {
  return `1 (task with ) in name) ${state} ${'0 '.repeat(18)}${start}\n`;
}

function procFixture() {
  const contents = new Map([
    ['/proc/self/mountinfo', procMount],
    [`${task}/stat`, stat('S')],
    [`${thread}/stat`, stat('I', '200')],
    [`${task}/maps`, anonymous + mappedFile],
    [`${thread}/maps`, anonymous],
  ]);
  const directories = new Map([
    ['/proc', ['self', '1']],
    ['/proc/1/task', ['1', '42']],
    [`${task}/fd`, [] as string[]],
    [`${thread}/fd`, ['9']],
  ]);
  const descriptor = { dev: 0x12310304n, ino: 9007199254740993n, isFile: () => true, isDirectory: () => false };
  const entries = (directory: string) => {
    const names = directories.get(directory);
    if (!names) { throw new Error(`unreadable directory ${directory}`); }
    return names;
  };
  const reader = {
    readText(file: string) {
      const contentsAtPath = contents.get(file);
      if (contentsAtPath === undefined) { throw new Error(`unreadable file ${file}`); }
      return contentsAtPath;
    },
    readLink: (_file: string) => 'pid:[4026531836]',
    entries,
    descriptorNames: entries,
    descriptorStat(file: string) {
      assert.equal(file, `${thread}/fd/9`);
      // Stat follows the descriptor to the inode through a different hard link.
      return descriptor;
    },
    procMount: () => ({ id: '12', type: 0x9fa0 }),
    now: () => 0,
  };
  return { reader, contents, directories };
}

test('mountinfo decodes escaped paths and reads options past optional fields', () => {
  assert.deepEqual(parseLinuxMounts('17 12 259:4 /scratch\\040space /mnt\\011cache\\134dir rw shared:2 master:3 - ext4 /dev/mock rw,data=ordered\n'), [
    { id: '17', root: '/scratch space', target: '/mnt\tcache\\dir', device: '259:4', type: 'ext4', options: ['rw', 'rw', 'data=ordered'] },
  ]);
  assert.equal(parseLinuxMounts('18 12 0:4 net:[4026533490] /run/netns/example rw - nsfs nsfs rw')[0].root, 'net:[4026533490]');
  assert.throws(() => parseLinuxMounts(`${procMount}\n17 12 259:4 /broken /target rw - ext4 /dev/mock`), /incomplete mount information/);
});

test('a stable host view matches mappings and hard-linked descriptors by device and inode', () => {
  const fixture = procFixture();
  const requested = new Set([mappedIdentity, '259:74500:9007199254740994', '0:0:0']);
  const both = observeFileUse(requested, fixture.reader);
  assert.equal(both.complete, true);
  assert.deepEqual([...both.active], [[mappedIdentity, 'open descriptor in PID 1']]);

  fixture.directories.set(`${thread}/fd`, []);
  const mappingOnly = observeFileUse(requested, fixture.reader);
  assert.equal(mappingOnly.complete, true);
  assert.deepEqual([...mappingOnly.active], [[mappedIdentity, 'file mapping in PID 1']]);
});

test('the same task files remain stable when their enumeration order changes', () => {
  const { reader, contents } = procFixture();
  const secondMapping = '3000-4000 r--s 00000000 103:12304 9007199254740994\n';
  const descriptor = reader.descriptorStat(`${thread}/fd/9`);
  const entries = reader.entries;
  let sweeps = 0;
  reader.entries = dir => {
    if (dir === '/proc' && ++sweeps === 2) {
      contents.set(`${task}/maps`, secondMapping + mappedFile);
    }
    return entries(dir);
  };
  contents.set(`${task}/maps`, mappedFile + secondMapping);
  reader.descriptorNames = dir => dir === `${thread}/fd`
    ? (sweeps === 1 ? ['9', '10'] : ['10', '9'])
    : entries(dir);
  reader.descriptorStat = () => descriptor;

  const observation = observeFileUse(new Set([mappedIdentity]), reader);
  assert.equal(sweeps, 2);
  assert.equal(observation.complete, true);
  assert.equal(observation.active.get(mappedIdentity), 'open descriptor in PID 1');
});

test('restricted or invalid proc views preserve positive matches and withhold absence evidence', () => {
  const requested = new Set([mappedIdentity]);
  const rejectedMounts = [
    procMount.replace('hidepid=off', 'hidepid=2'),
    procMount.replace('/ /proc', '/subtree /proc'),
    `${procMount}\n13 12 0:4 /other /proc/1/task rw - proc proc rw`,
    `${procMount}\nmalformed`,
  ];
  for (const mount of rejectedMounts) {
    const { reader, contents } = procFixture();
    contents.set('/proc/self/mountinfo', mount);
    const observation = observeFileUse(requested, reader);
    assert.equal(observation.complete, false, mount);
    assert.equal(observation.active.get(mappedIdentity), 'open descriptor in PID 1');
  }
  for (const target of ['/proc/1/ns/pid', '/proc/self/ns/pid']) {
    const { reader } = procFixture();
    const hostLink = reader.readLink;
    reader.readLink = file => file === target ? 'pid:[5678]' : hostLink(file);
    assert.equal(observeFileUse(requested, reader).complete, false, target);
  }
});

test('unreadable maps, malformed mappings and disappearing descriptors withhold absence evidence', () => {
  const requested = new Set([mappedIdentity]);
  const fixture = procFixture();
  fixture.contents.delete(`${task}/maps`);
  assert.equal(observeFileUse(requested, fixture.reader).complete, false);
  fixture.contents.set(`${task}/maps`, mappedFile + 'corrupt mapping\n');
  assert.equal(observeFileUse(requested, fixture.reader).complete, false);
  fixture.contents.set(`${task}/maps`, mappedFile);
  fixture.reader.descriptorStat = () => { throw new Error('descriptor disappeared'); };
  const raced = observeFileUse(requested, fixture.reader);
  assert.equal(raced.complete, false);
  assert.equal(raced.active.get(mappedIdentity), 'file mapping in PID 1');
});

test('a stable zombie has no file use, while an exit or PID reuse during observation is unresolved', () => {
  const requested = new Set([mappedIdentity]);
  const fixture = procFixture();
  fixture.contents.set(`${thread}/stat`, stat('Z', '200'));
  fixture.contents.delete(`${thread}/maps`);
  fixture.directories.delete(`${thread}/fd`);
  assert.equal(observeFileUse(requested, fixture.reader).complete, true);

  for (const replacement of [stat('Z'), stat('S', '101')]) {
    const { reader, contents } = procFixture();
    const readText = reader.readText;
    reader.readText = file => {
      const text = readText(file);
      if (file === `${task}/maps`) { contents.set(`${task}/stat`, replacement); }
      return text;
    };
    assert.equal(observeFileUse(requested, reader).complete, false);
  }

  const { reader } = procFixture();
  const list = reader.entries;
  let sweeps = 0;
  reader.entries = dir => dir === '/proc' && ++sweeps === 2 ? ['1', '99'] : list(dir);
  assert.equal(observeFileUse(requested, reader).complete, false);
  assert.equal(sweeps, 2);
});
