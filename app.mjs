import { spawn } from 'node:child_process';
import { chmodSync, createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listRuns, scoreRun } from './eval.mjs';
import { CONTEXT_USAGE, parseContext } from './lib.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT) || 4173;
const HOST = '127.0.0.1'; // this computer only
const reportsRoot = join(root, 'reports');
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.css': 'text/css', '.js': 'text/javascript',
};

// The current audit, kept in memory. Only one runs at a time.
let job = null;
const clients = new Set();

const send = (event, data) => {
  for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const clean = (text) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function onOutput(chunk) {
  for (const raw of clean(chunk.toString()).split(/[\r\n]+/)) {
    const line = raw.trim();
    if (!line || line === job.lines.at(-1)) continue;
    job.lines.push(line);
    if (job.lines.length > 400) job.lines.shift();
    const step = line.match(/^(\d+)\/(\d+) (.+)$/);
    if (step) {
      job.step = { current: Number(step[1]), total: Number(step[2]), label: step[3] };
      send('step', job.step);
    }
    const done = line.match(/^Done: (.+report\.html)$/);
    if (done) job.report = `/${done[1].split(sep).join('/')}`;
    send('line', line);
  }
}

function startAudit(body) {
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const url = text(body.url);
  try {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error();
  } catch {
    return { error: 'Enter a full address that starts with http:// or https://' };
  }
  const args = [url];
  for (const key of ['goal', 'audience', 'source', 'visitors', 'conversion']) {
    const value = text(String(body[key] ?? ''));
    if (value) args.push(`--${key}=${value}`);
  }
  if (body.agent) args.push('--agent');
  if (body.skipCro) args.push('--skip-cro');
  const { errors } = parseContext(args.slice(1), ['agent', 'skip-cro']);
  if (errors.length) return { error: `${errors.join('. ')}. Options: ${CONTEXT_USAGE}` };

  const child = spawn(process.execPath, ['audit.mjs', ...args], {
    cwd: root, env: { ...process.env, AUDITOR_NO_OPEN: '1' }, detached: true,
  });
  job = { url, status: 'running', lines: [], step: null, report: null, child, startedAt: Date.now() };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  child.on('error', (error) => onOutput(`Error: ${error.message}`));
  child.on('close', (code) => {
    if (job.status === 'running') job.status = code === 0 && job.report ? 'done' : 'failed';
    send('status', publicJob());
  });
  send('status', publicJob());
  return {};
}

const publicJob = () => (job ? {
  url: job.url, status: job.status, step: job.step, report: job.report,
  seconds: Math.round((Date.now() - job.startedAt) / 1000),
} : null);

function pastRuns() {
  return listRuns().reverse().slice(0, 30).map((folder) => {
    const m = scoreRun(folder);
    const report = join(folder, 'output', 'report.html');
    return m && existsSync(report) ? {
      url: m.url, when: m.reviewedAt, high: m.review.high, medium: m.review.medium, low: m.review.low,
      ideas: m.cro?.ideas ?? 0, report: `/${relative(root, report).split(sep).join('/')}`,
    } : null;
  }).filter(Boolean);
}

function saveKey(key) {
  if (!/^sk-ant-[\w-]{20,}$/.test(key)) return 'That does not look like an Anthropic API key (it starts with sk-ant-).';
  const lines = existsSync(envFile) ? readFileSync(envFile, 'utf8').split('\n') : [];
  const kept = lines.filter((l) => l.trim() && !l.startsWith('ANTHROPIC_API_KEY='));
  writeFileSync(envFile, `${[...kept, `ANTHROPIC_API_KEY=${key}`].join('\n')}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  process.env.ANTHROPIC_API_KEY = key;
  return null;
}

const json = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 20000) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolveBody(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); }
    });
  });
}

function serveFile(res, file) {
  const real = resolve(file);
  // Only files inside reports/ or the app folder, never anything else in the project
  const allowed = [reportsRoot, join(root, 'app')].some((dir) => real.startsWith(dir + sep));
  if (!allowed || !existsSync(real) || !statSync(real).isFile() || !TYPES[extname(real)]) {
    res.writeHead(404).end('Not found');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(real)], 'x-content-type-options': 'nosniff' });
  createReadStream(real).pipe(res);
}

const server = createServer(async (req, res) => {
  // Block other websites and DNS tricks from driving this app
  const allowedHosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  if (!allowedHosts.includes(req.headers.host)) return void res.writeHead(403).end('Forbidden');
  const path = new URL(req.url, `http://${req.headers.host}`).pathname;

  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (req.headers['x-auditor'] !== '1' || (origin && !allowedHosts.some((h) => origin === `http://${h}`))) {
      return void res.writeHead(403).end('Forbidden');
    }
  } else if (req.method !== 'GET') {
    return void res.writeHead(405).end();
  }

  try {
    if (req.method === 'GET') {
      if (path === '/api/ping') return void res.writeHead(200).end('ok');
      if (path === '/favicon.ico') return void res.writeHead(204).end();
      if (path === '/') return serveFile(res, join(root, 'app', 'index.html'));
      if (path === '/api/state') {
        return json(res, 200, {
          hasKey: Boolean(process.env.ANTHROPIC_API_KEY), job: publicJob(),
          lines: job?.lines ?? [], runs: pastRuns(), usage: CONTEXT_USAGE,
        });
      }
      if (path === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (path.startsWith('/reports/')) return serveFile(res, join(root, decodeURIComponent(path)));
      return void res.writeHead(404).end('Not found');
    }

    const body = await readBody(req);
    if (path === '/api/audit') {
      if (job?.status === 'running') return json(res, 409, { error: 'An audit is already running.' });
      if (!process.env.ANTHROPIC_API_KEY) return json(res, 400, { error: 'Add your API key first.' });
      const result = startAudit(body);
      return json(res, result.error ? 400 : 200, result);
    }
    if (path === '/api/cancel') {
      if (job?.status === 'running') {
        job.status = 'cancelled';
        try { process.kill(-job.child.pid, 'SIGTERM'); } catch { job.child.kill(); }
        send('status', publicJob());
      }
      return json(res, 200, {});
    }
    if (path === '/api/key') {
      const error = saveKey(typeof body.key === 'string' ? body.key.trim() : '');
      return json(res, error ? 400 : 200, error ? { error } : {});
    }
    if (path === '/api/quit') {
      if (job?.status === 'running') {
        try { process.kill(-job.child.pid, 'SIGTERM'); } catch { job.child.kill(); }
      }
      json(res, 200, {});
      setTimeout(() => process.exit(0), 200);
      return;
    }
    res.writeHead(404).end('Not found');
  } catch (error) {
    json(res, 400, { error: error.message });
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.log(`Already running at http://localhost:${PORT}`);
    process.exit(0);
  }
  console.error(`Error: ${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Landing page auditor: http://localhost:${PORT}`);
  if (process.platform === 'darwin' && !process.env.AUDITOR_NO_OPEN) {
    spawn('open', [`http://localhost:${PORT}`], { stdio: 'ignore' }).unref();
  }
});
