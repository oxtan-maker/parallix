// Adapted from px-0086.04's per-process-lines.cjs and px-0086.03's verify-raw.py.
const { readdirSync, readFileSync } = require('node:fs');
const { relative, resolve } = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const { TestCoverage } = require('internal/test_runner/coverage');

const [rawDir, filters, ...assigned] = process.argv.slice(2);
const { includes, excludes } = JSON.parse(filters);
const cwd = process.cwd();
const checkoutUrl = pathToFileURL(cwd).href + '/';
const expected = new Set(assigned);
const options = {
  cwd,
  sourceMaps: true,
  coverageIncludeGlobs: includes,
  coverageExcludeGlobs: excludes,
};
function attributeProcesses(names) {
  const coveredSuites = new Set();
  const linesByPath = new Map();
  for (const name of names) {
    if (!/^coverage-\d+-\d+-\d+\.json$/.test(name)) {
      throw new Error(`Unexpected raw coverage payload: ${name}`);
    }
    const raw = JSON.parse(readFileSync(resolve(rawDir, name), 'utf8'));
    const scripts = raw.result.filter(script => script.url.startsWith(checkoutUrl));
    for (const script of scripts) {
      const file = relative(cwd, fileURLToPath(script.url));
      if (expected.has(file)) { coveredSuites.add(file); }
    }
    const engine = new TestCoverage(rawDir, undefined, options);
    // Source-map and attribute each process separately, before joining line hits.
    engine.getCoverageFromDirectory = () => engine.mapCoverageWithSourceMap({
      result: scripts.filter(script => !engine.shouldSkipFileCoverage(script.url)),
      'source-map-cache': raw['source-map-cache'],
    }).filter(script => script.url.startsWith(checkoutUrl) && !engine.shouldSkipFileCoverage(script.url));
    for (const file of engine.summary().files) {
      const key = relative(cwd, file.path);
      const lines = linesByPath.get(key) ?? new Map();
      for (const { line, count } of file.lines) {
        lines.set(line, Math.max(lines.get(line) ?? 0, count > 0 ? 1 : 0));
      }
      linesByPath.set(key, lines);
    }
  }
  return { coveredSuites, linesByPath };
}

function startCollector(names) {
  const worker = new Worker(__filename, { argv: process.argv.slice(2), workerData: names });
  const result = new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`Coverage collector exited ${code} without a result`)));
  });
  return { worker, result };
}

async function collectInParallel(names) {
  const partitions = [[], []];
  for (const [index, name] of names.entries()) { partitions[index % partitions.length].push(name); }
  const collectors = partitions.map(startCollector);
  try {
    return await Promise.all(collectors.map(collector => collector.result));
  } finally {
    await Promise.all(collectors.map(collector => collector.worker.terminate()));
  }
}

async function main() {
  const names = readdirSync(rawDir).sort();
  // Parallelize attribution, then union only line hits. V8 ranges from
  // different processes must never share a coverage engine.
  const reports = names.length < 2 ? [attributeProcesses(names)] : await collectInParallel(names);
  const coveredSuites = new Set();
  const linesByPath = new Map();
  for (const report of reports) {
    for (const suite of report.coveredSuites) { coveredSuites.add(suite); }
    for (const [file, incoming] of report.linesByPath) {
      const lines = linesByPath.get(file) ?? new Map();
      for (const [line, count] of incoming) { lines.set(line, Math.max(lines.get(line) ?? 0, count)); }
      linesByPath.set(file, lines);
    }
  }
  if (coveredSuites.size !== expected.size || !linesByPath.size) {
    throw new Error('Raw coverage is missing assigned suites or source lines');
  }
  const lcov = [];
  for (const [file, lines] of linesByPath) {
    lcov.push('SF:' + file);
    for (const [line, count] of lines) { lcov.push(`DA:${line},${count}`); }
    lcov.push('end_of_record');
  }
  process.stdout.write(JSON.stringify({ coveredSuites: [...coveredSuites], lcov: lcov.join('\n') + '\n' }));
}

if (isMainThread) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  parentPort.postMessage(attributeProcesses(workerData));
}
