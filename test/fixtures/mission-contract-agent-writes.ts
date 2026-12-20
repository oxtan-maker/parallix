// Agent fixture setup for the ad hoc lifecycle integration contract.
import { run } from '../../src/composition/create-cli.js';

const [slug, serializedWrites] = process.argv.slice(2);
const writes = JSON.parse(serializedWrites) as string[][];
for (const args of writes) {
  const code = await run([...args, '--slug', slug], { baseCwd: process.cwd() });
  if (code !== 0) { process.exitCode = code; break; }
}
