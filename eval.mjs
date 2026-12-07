import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const [command, ...rest] = process.argv.slice(2);

const USAGE = `Usage:
  node eval.mjs score [run folders...]     check saved runs (default: every run in reports/)
  node eval.mjs run --label=NAME [--sites=eval/sites.txt] [audit options]
  node eval.mjs compare NAME_A NAME_B      compare two labeled runs`;

const readJson = (folder, file) => {
  const path = join(folder, 'output', file);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
};
const count = (items, test) => items.filter(test).length;
const avg = (numbers) => (numbers.length
  ? numbers.reduce((a, b) => a + b, 0) / numbers.length : 0);

// Wording the CRO rules forbid: lift numbers and fake urgency
const LIFT = /\b\d+(\.\d+)?\s?%/;
const URGENCY = /\b(limited[- ]time|only \d+ (left|spots|seats)|hurry|countdown|ends (soon|today)|last chance)\b/i;
const NEEDS_MATERIAL = /testimonial|client logo|logos|case stud|reviews?\b|guarantee/i;

// Turn one run folder into numbers, plus flags for things that look wrong
export function scoreRun(folder) {
  const findings = readJson(folder, 'findings.json');
  if (!findings) return null;
  const cro = readJson(folder, 'cro.json');
  const prep = readJson(folder, 'prep.json');
  const flags = [];

  const list = findings.findings;
  const issues = list.filter((f) => f.status === 'issue');
  // One status per check: issue if any finding for it is an issue, then unclear, then pass
  const statuses = {};
  for (const f of list) {
    const rank = { issue: 2, unclear: 1, pass: 0 };
    if (!(f.check in statuses) || rank[f.status] > rank[statuses[f.check]]) statuses[f.check] = f.status;
  }
  const covered = Object.keys(statuses).length;
  const issueChecks = count(Object.values(statuses), (s) => s === 'issue');
  const metrics = {
    folder: relative(root, folder),
    url: findings.url,
    reviewedAt: findings.reviewedAt,
    views: ['desktop', 'mobile'].filter((v) => existsSync(join(folder, 'output', `${v}.json`))),
    prepActions: prep ? prep.actions.length : null,
    review: {
      issues: issues.length,
      high: count(issues, (f) => f.severity === 'high'),
      medium: count(issues, (f) => f.severity === 'medium'),
      low: count(issues, (f) => f.severity === 'low'),
      unclear: count(list, (f) => f.status === 'unclear'),
      pass: count(list, (f) => f.status === 'pass'),
      covered,
      pointing: count(issues, (f) => f.element),
      issueChecks,
      statuses,
    },
    cro: null,
    tokens: findings.usage ? findings.usage.input + findings.usage.output : null,
    flags,
  };

  if (metrics.views.length < 2) flags.push(`only captured ${metrics.views.join(', ') || 'nothing'}`);
  if (covered < 10) flags.push(`review covers ${covered} of 10 checks`);
  if (!issues.length) flags.push('no issues found, which is unlikely for a real page');
  if (issueChecks >= 9) flags.push(`${issueChecks} of 10 checks are issues, so the review may be too harsh`);
  if (metrics.review.unclear > 3) flags.push(`${metrics.review.unclear} checks are "unclear", so the review may be vague`);
  if (issues.length && metrics.review.pointing / issues.length < 0.5) {
    flags.push('fewer than half of the issues point to an element');
  }

  if (cro) {
    const ideas = cro.ideas;
    const scores = ideas.map((i) => i.score);
    metrics.cro = {
      ideas: ideas.length,
      topScore: Math.max(0, ...scores),
      distinctScores: new Set(scores).size,
      needsInput: count(ideas, (i) => i.needsInput),
      pointing: count(ideas, (i) => i.element),
      categories: [...new Set(ideas.map((i) => i.category))].length,
    };
    if (cro.usage && metrics.tokens !== null) metrics.tokens += cro.usage.input + cro.usage.output;
    if (ideas.length < 5 || ideas.length > 8) flags.push(`${ideas.length} conversion ideas, expected 5 to 8`);
    if (ideas.length > 2 && metrics.cro.distinctScores < 3) flags.push('conversion scores barely vary');
    if (metrics.cro.categories < 3) flags.push(`ideas cover only ${metrics.cro.categories} categories`);
    for (const idea of ideas) {
      const text = `${idea.hypothesis} ${idea.change}`;
      if (LIFT.test(text)) flags.push(`idea #${idea.rank} mentions a percentage: "${idea.title}"`);
      if (URGENCY.test(text)) flags.push(`idea #${idea.rank} may suggest fake urgency: "${idea.title}"`);
      if (NEEDS_MATERIAL.test(idea.change) && !idea.needsInput) {
        flags.push(`idea #${idea.rank} needs real material but "Needs from you" is empty: "${idea.title}"`);
      }
    }
  } else {
    flags.push('no conversion ideas saved for this run');
  }
  return metrics;
}

export function listRuns() {
  const base = join(root, 'reports');
  if (!existsSync(base)) return [];
  return readdirSync(base).sort().flatMap((site) => {
    const dir = join(base, site);
    return readdirSync(dir).sort().map((stamp) => join(dir, stamp))
      .filter((folder) => existsSync(join(folder, 'output', 'findings.json')));
  });
}

const pad = (value, width) => String(value).padEnd(width);

function printTable(runs) {
  console.log(`\n${pad('Run', 52)}${pad('H/M/L', 8)}${pad('Unclear', 9)}${pad('Ideas', 7)}${pad('Tokens', 9)}Flags`);
  for (const m of runs) {
    const { review: r, cro } = m;
    console.log(`${pad(m.folder.replace(/^reports\//, '').slice(0, 50), 52)}`
      + `${pad(`${r.high}/${r.medium}/${r.low}`, 8)}${pad(r.unclear, 9)}${pad(cro ? cro.ideas : '-', 7)}`
      + `${pad(m.tokens ?? '-', 9)}${m.flags.length}`);
  }
  for (const m of runs.filter((x) => x.flags.length)) {
    console.log(`\n${m.folder.replace(/^reports\//, '')}`);
    for (const flag of m.flags) console.log(`  - ${flag}`);
  }
}

// How often repeated runs of the same page agree on each check
function printConsistency(runs) {
  const byUrl = new Map();
  for (const m of runs) byUrl.set(m.url, [...(byUrl.get(m.url) ?? []), m]);
  for (const [url, group] of byUrl) {
    if (group.length < 2) continue;
    const checks = Object.keys(group[0].review.statuses);
    const unstable = [];
    let agree = 0;
    for (const check of checks) {
      const votes = group.map((m) => m.review.statuses[check]);
      const top = Math.max(...['pass', 'issue', 'unclear'].map((s) => count(votes, (v) => v === s)));
      agree += top / group.length;
      if (top < group.length) unstable.push(`${check} (${[...new Set(votes)].join(' / ')})`);
    }
    const percent = Math.round((agree / checks.length) * 100);
    const issueCounts = group.map((m) => m.review.issueChecks);
    const tops = group.filter((m) => m.cro).map((m) => m.cro.topScore);
    console.log(`\nConsistency for ${url} (${group.length} runs): ${percent}% of checks agree`);
    console.log(`  checks with issues per run: ${issueCounts.join(', ')}`);
    if (tops.length > 1) console.log(`  top idea score per run: ${tops.join(', ')}`);
    if (unstable.length) console.log(`  checks that change between runs: ${unstable.join(', ')}`);
  }
}

function score(args) {
  const folders = args.length ? args.map((a) => join(process.cwd(), a)) : listRuns();
  const runs = folders.map(scoreRun).filter(Boolean);
  if (!runs.length) {
    console.error('No saved runs found. Run: node audit.mjs https://example.com');
    process.exit(1);
  }
  printTable(runs);
  printConsistency(runs);
  return runs;
}

function run(args) {
  const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const label = option('label');
  if (!label || !/^[\w.-]+$/.test(label)) {
    console.error(`Give the run a name, such as --label=baseline\n${USAGE}`);
    process.exit(1);
  }
  const sitesFile = join(root, option('sites') ?? 'eval/sites.txt');
  if (!existsSync(sitesFile)) {
    console.error(`Missing ${relative(root, sitesFile)}`);
    process.exit(1);
  }
  const sites = readFileSync(sitesFile, 'utf8').split('\n')
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const auditArgs = args.filter((a) => !a.startsWith('--label=') && !a.startsWith('--sites='));

  const results = [];
  for (const [i, site] of sites.entries()) {
    console.log(`\n=== ${i + 1}/${sites.length} ${site}`);
    const before = new Set(listRuns());
    const started = Date.now();
    // Output goes straight to the terminal so progress shows while it runs
    const out = spawnSync(process.execPath, [join(root, 'audit.mjs'), site, ...auditArgs], {
      cwd: root, stdio: 'inherit',
    });
    const seconds = Math.round((Date.now() - started) / 1000);
    const folder = listRuns().filter((f) => !before.has(f)).at(-1);
    if (out.status !== 0 || !folder) {
      results.push({ url: site, seconds, error: 'the audit did not finish' });
      continue;
    }
    results.push({ url: site, seconds, metrics: scoreRun(folder) });
  }

  mkdirSync(join(root, 'eval', 'results'), { recursive: true });
  const file = join(root, 'eval', 'results', `${label}.json`);
  writeFileSync(file, JSON.stringify({ label, createdAt: new Date().toISOString(), auditArgs, results }, null, 2));

  const scored = results.filter((r) => r.metrics).map((r) => r.metrics);
  if (scored.length) printTable(scored);
  for (const r of results.filter((x) => x.error)) console.log(`\nFailed: ${r.url} (${r.error})`);
  console.log(`\nSaved ${relative(root, file)}`);
}

function compare([a, b]) {
  if (!a || !b) {
    console.error(USAGE);
    process.exit(1);
  }
  const load = (label) => {
    const file = join(root, 'eval', 'results', `${label}.json`);
    if (!existsSync(file)) {
      console.error(`No saved run named "${label}" in eval/results/`);
      process.exit(1);
    }
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const [first, second] = [load(a), load(b)];
  const delta = (x, y) => (x === null || y === null || x === undefined || y === undefined
    ? '-' : `${x} → ${y}`);
  console.log(`\n${pad('Page', 38)}${pad('Issues', 11)}${pad('Unclear', 11)}${pad('Ideas', 10)}${pad('Flags', 10)}Tokens`);
  for (const next of second.results) {
    const prev = first.results.find((r) => r.url === next.url);
    if (!prev?.metrics || !next.metrics) {
      console.log(`${pad(next.url.slice(0, 36), 38)}missing or failed in one run`);
      continue;
    }
    const [p, n] = [prev.metrics, next.metrics];
    console.log(`${pad(next.url.replace(/^https?:\/\//, '').slice(0, 36), 38)}`
      + `${pad(delta(p.review.issues, n.review.issues), 11)}${pad(delta(p.review.unclear, n.review.unclear), 11)}`
      + `${pad(delta(p.cro?.ideas, n.cro?.ideas), 10)}${pad(delta(p.flags.length, n.flags.length), 10)}${delta(p.tokens, n.tokens)}`);
    const gone = p.flags.filter((f) => !n.flags.includes(f));
    const added = n.flags.filter((f) => !p.flags.includes(f));
    for (const f of gone) console.log(`    fixed: ${f}`);
    for (const f of added) console.log(`    new:   ${f}`);
  }
}

if (basename(process.argv[1] ?? '') === 'eval.mjs') {
  if (command === 'score') score(rest);
  else if (command === 'run') run(rest);
  else if (command === 'compare') compare(rest);
  else {
    console.error(USAGE);
    process.exit(1);
  }
}
