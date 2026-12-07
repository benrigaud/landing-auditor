import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTEXT_USAGE, parseContext } from './lib.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const address = args.find((a) => !a.startsWith('--'));
const headed = args.includes('--headed');
const dryRun = args.includes('--dry-run'); // capture and prepare only, no API call
const skipCro = args.includes('--skip-cro'); // leave out the conversion ideas
const useAgent = args.includes('--agent'); // clear popups and banners before capturing

// Optional business context for the conversion ideas
const { context, errors } = parseContext(args, ['headed', 'dry-run', 'skip-cro', 'agent']);
const contextArgs = Object.entries(context).map(([key, value]) => `--${key}=${value}`);

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

let url;
try {
  url = new URL(address);
} catch {
  fail('Usage: node audit.mjs https://example.com [--headed] [--dry-run] [--skip-cro] [--agent] '
    + `[${CONTEXT_USAGE}]`);
}
if (errors.length) fail(errors.join('. '));
if (!['http:', 'https:'].includes(url.protocol)) fail('The address must start with http or https.');

// Check the API key first, so a missing key doesn't waste a capture
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (!dryRun && !process.env.ANTHROPIC_API_KEY) {
  fail('Add ANTHROPIC_API_KEY to the .env file in the project folder.');
}

// One folder per run, such as reports/example.com-pricing/2026-01-31_14-05-09
const slug = `${url.hostname}${url.pathname}`
  .replace(/[^a-z0-9.]+/gi, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 80);
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  + `_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
const runFolder = join(root, 'reports', slug, stamp);
mkdirSync(runFolder, { recursive: true });

// Each script writes to output/ inside the run folder
function run(step, script, scriptArgs = []) {
  console.log(`\n${step}`);
  const result = spawnSync(process.execPath, [join(root, script), ...scriptArgs], {
    cwd: runFolder,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    fail(`${script} did not finish. Files so far are in ${relative(root, runFolder)}`);
  }
}

// The agent needs the API too, so a dry run captures without it
if (useAgent && dryRun) console.log('Dry run: skipping --agent, it needs the API.');
const agent = useAgent && !dryRun;
const steps = (skipCro ? 3 : 4) + (agent ? 1 : 0);
let step = 1;
if (agent) run(`${step++}/${steps} Prepare page`, 'agent.mjs', [url.href, ...(headed ? ['--headed'] : [])]);
run(`${step++}/${steps} Capture`, 'capture.mjs', [
  url.href, ...(headed ? ['--headed'] : []), ...(agent ? ['--prep'] : []),
]);

const missing = ['desktop', 'mobile']
  .filter((view) => !existsSync(join(runFolder, 'output', `${view}.json`)));
if (missing.length) fail(`The page could not be captured on ${missing.join(' and ')}.`);

run(`${step++}/${steps} Review`, 'review.mjs', dryRun ? ['--dry-run'] : []);
if (dryRun) {
  console.log(`\nDry run finished. Captures are in ${relative(root, runFolder)}`);
  process.exit(0);
}

if (!skipCro) run(`${step++}/${steps} Conversion ideas`, 'cro.mjs', contextArgs);
run(`${step}/${steps} Report`, 'report.mjs');

const report = join(runFolder, 'output', 'report.html');
console.log(`\nDone: ${relative(root, report)}`);
// The local app sets AUDITOR_NO_OPEN and shows the report itself
if (process.platform === 'darwin' && !process.env.AUDITOR_NO_OPEN) spawnSync('open', [report]);
