import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

// Findings and page text are untrusted, so escape everything placed in the HTML
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// Embed images so the report is a single file you can share
async function embed(path, width) {
  try {
    const jpeg = await sharp(path)
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch {
    console.warn(`Warning: could not include ${path}`);
    return null;
  }
}

// Cut the area around one element out of the full screenshot and outline it
async function cropElement(view, box, pageWidth) {
  const path = `output/${view}-full.png`;
  const image = await sharp(path).metadata();
  const scale = image.width / pageWidth;

  // Show some surroundings: at least 640 px wide on desktop, full width on mobile
  const width = Math.min(pageWidth, Math.max(box.width + 80, view === 'desktop' ? 640 : pageWidth));
  const height = Math.min(Math.max(box.height + 80, 260), 900);
  const left = Math.max(0, Math.min(box.x + box.width / 2 - width / 2, pageWidth - width));
  const top = Math.max(0, box.height + 80 > height ? box.y - 40 : box.y + box.height / 2 - height / 2);

  const area = {
    left: Math.round(left * scale),
    top: Math.round(top * scale),
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
  area.width = Math.min(area.width, image.width - area.left);
  area.height = Math.min(area.height, image.height - area.top);
  if (area.width < 1 || area.height < 1) return null;

  // Outline, kept inside the crop
  const x1 = Math.max(3, (box.x - left) * scale - 6);
  const y1 = Math.max(3, (box.y - top) * scale - 6);
  const x2 = Math.min(area.width - 3, (box.x - left + box.width) * scale + 6);
  const y2 = Math.min(area.height - 3, (box.y - top + box.height) * scale + 6);
  if (x2 <= x1 || y2 <= y1) return null;

  const outline = Buffer.from(
    `<svg width="${area.width}" height="${area.height}">
      <rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" rx="8"
        fill="none" stroke="#e7000b" stroke-width="${Math.max(3, Math.round(2 * scale))}"/>
    </svg>`,
  );
  const marked = await sharp(path)
    .extract(area)
    .composite([{ input: outline, top: 0, left: 0 }])
    .png()
    .toBuffer();
  const jpeg = await sharp(marked)
    .resize({ width: view === 'desktop' ? 1200 : 600, withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

// Add a crop to each item that points to an element from the matching capture
async function addCrops(meta, items, rerun) {
  for (const view of ['desktop', 'mobile']) {
    let data;
    try {
      data = JSON.parse(await readFile(`output/${view}.json`, 'utf8'));
    } catch {
      continue;
    }
    if (!meta.captures || data.url !== meta.url || data.capturedAt !== meta.captures[view]) {
      console.warn(`No ${view} crops: run ${rerun} again after capturing`);
      continue;
    }
    for (const f of items) {
      if (f.status === 'pass') continue;
      const element = data.elements.find((el) => el.id === f.element);
      if (!element) continue;
      try {
        f.crop = await cropElement(view, element.box, data.pageWidth);
        f.cropView = view;
      } catch (error) {
        console.warn(`Warning: no crop for ${f.title ?? `check ${f.check}`}: ${error.message}`);
      }
    }
  }
}

const figure = (f) => {
  if (!f.crop) return '';
  const label = f.elementRole === 'context' ? 'Related area' : 'Highlighted area';
  return `<figure class="crop ${f.cropView}">
      <img src="${f.crop}" alt="${label} on ${f.cropView}">
      <figcaption>${label} · ${f.cropView}</figcaption>
    </figure>`;
};

const card = (f) => `
  <article class="card ${escapeHtml(f.severity)}" data-severity="${escapeHtml(f.severity)}">
    <p class="meta">
      ${f.status === 'issue' ? `<span class="badge">${escapeHtml(f.severity)}</span>` : ''}
      Check ${escapeHtml(f.check)} · ${escapeHtml(f.view)}
    </p>
    <h3>${escapeHtml(f.checkText)}</h3>
    ${figure(f)}
    <h4>What we saw</h4>
    <p>${escapeHtml(f.evidence)}</p>
    <h4>${f.status === 'unclear' ? 'How to test' : 'Suggested fix'}</h4>
    <p>${escapeHtml(f.fix)}</p>
  </article>`;

const ideaCard = (idea) => `
  <article class="card idea">
    <p class="meta"><span class="rank">#${idea.rank}</span>
      ${escapeHtml(idea.category)} · ${escapeHtml(idea.view)} · Priority ${escapeHtml(idea.score)}</p>
    <h3>${escapeHtml(idea.title)}</h3>
    ${figure(idea)}
    <h4>Problem</h4>
    <p>${escapeHtml(idea.problem)}</p>
    <h4>Hypothesis</h4>
    <p>${escapeHtml(idea.hypothesis)}</p>
    <h4>Change to test</h4>
    <p>${escapeHtml(idea.change)}</p>
    <h4>Metric</h4>
    <p>${escapeHtml(idea.metric)}</p>
    ${idea.needsInput
    ? `<p class="needs"><strong>Needs from you:</strong> ${escapeHtml(idea.needsInput)}</p>` : ''}
    <div class="scores">
      <span class="chip">Impact <strong>${escapeHtml(idea.impact)}/5</strong></span>
      <span class="chip">Confidence <strong>${escapeHtml(idea.confidence)}/5</strong></span>
      <span class="chip">Effort <strong>${escapeHtml(idea.effort)}/5</strong></span>
    </div>
    ${idea.relatedChecks.length
    ? `<p class="meta">Related checks: ${idea.relatedChecks.map(escapeHtml).join(', ')}</p>` : ''}
  </article>`;

const croSection = (cro) => {
  if (!cro.ideas.length) return '';
  const given = [['audience', 'Audience'], ['source', 'Traffic source']]
    .filter(([key]) => cro.context?.[key])
    .map(([key, label]) => `<li>${label}: ${escapeHtml(cro.context[key])}</li>`);
  return `<section id="ideas"><h2>Conversion ideas (${cro.ideas.length})</h2>
    <p class="lede">Experiments to test, ranked by priority. These are opportunities, not defects.</p>
    <div class="card note">
      <h4>Goal</h4>
      <p>${escapeHtml(cro.goal)}</p>
      ${given.length ? `<ul>${given.join('')}</ul>` : ''}
      ${cro.assumptions.length
    ? `<h4>Assumptions</h4><ul>${cro.assumptions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>`
    : ''}
      <h4>Before you test</h4>
      <p>${escapeHtml(cro.testing.text)}</p>
      <p class="meta">These are hypotheses, not predictions. Priority = impact × confidence ÷ effort.</p>
    </div>
    ${cro.ideas.map(ideaCard).join('')}
  </section>`;
};

async function main() {
  const report = JSON.parse(await readFile('output/findings.json', 'utf8'));
  const capture = JSON.parse(await readFile('output/desktop.json', 'utf8'));

  // Conversion ideas are optional, and only used if they match this review
  let cro = null;
  if (existsSync('output/cro.json')) {
    cro = JSON.parse(await readFile('output/cro.json', 'utf8'));
    if (cro.url !== report.url
      || JSON.stringify(cro.captures) !== JSON.stringify(report.captures)) {
      console.warn('Conversion ideas left out: they are from an earlier capture. Run cro.mjs again.');
      cro = null;
    }
  }

  // Notes from agent.mjs, if it prepared this page before capture
  let prepNotes = [];
  if (existsSync('output/prep.json')) {
    const prep = JSON.parse(await readFile('output/prep.json', 'utf8'));
    if (prep.url === report.url && Array.isArray(prep.notes)) prepNotes = prep.notes;
  }

  await addCrops(report, report.findings, 'review.mjs');
  if (cro) await addCrops(cro, cro.ideas, 'cro.mjs');

  const order = { high: 0, medium: 1, low: 2, none: 3 };
  const byStatus = (status) => report.findings
    .filter((f) => f.status === status)
    .sort((a, b) => order[a.severity] - order[b.severity]);
  const issues = byStatus('issue');
  const unclear = byStatus('unclear');
  const passed = byStatus('pass');

  const stats = ['high', 'medium', 'low'].map((level) => `
    <div class="stat ${level}">
      <strong>${issues.filter((f) => f.severity === level).length}</strong>${level}
    </div>`).join('');

  // Skip screenshots if the folder now holds a capture of a different page
  let shots = '';
  if (capture.url === report.url) {
    for (const [view, width] of [['desktop', 1200], ['mobile', 500]]) {
      const src = await embed(`output/${view}-fold.png`, width);
      if (src) {
        shots += `<figure class="${view}"><img src="${src}" alt="First screen on ${view}">
          <figcaption>First screen, ${view}</figcaption></figure>`;
      }
    }
  } else {
    console.warn('Screenshots left out: they belong to a different page than the findings');
  }

  // Filter buttons start hidden and appear only if the browser runs the script
  const filters = `<div class="filters" role="group" aria-label="Filter issues by severity" hidden>
    ${['all', 'high', 'medium', 'low'].map((level) => {
      const count = level === 'all'
        ? issues.length
        : issues.filter((f) => f.severity === level).length;
      return `<button type="button" data-filter="${level}"
        aria-pressed="${level === 'all'}" ${count ? '' : 'disabled'}>${level} (${count})</button>`;
    }).join('')}
  </div>`;

  const section = (title, items, id = '', controls = '', lede = '', after = '') => (items.length
    ? `<section id="${id}"><h2>${title} (${items.length})</h2>${lede ? `<p class="lede">${lede}</p>` : ''}${controls}${items.map(card).join('')}${after}</section>`
    : '');

  // Jump links at the top, and a pointer at the end of the issues
  const navItems = [
    issues.length && ['issues', 'Issues to fix', issues.length],
    cro?.ideas.length && ['ideas', 'Conversion ideas', cro.ideas.length],
    unclear.length && ['manual', 'To test manually', unclear.length],
    passed.length && ['passed', 'Passed', passed.length],
  ].filter(Boolean);
  const nav = navItems.length > 1
    ? `<nav class="jump" aria-label="Report sections">${navItems.map(([id, label, n]) =>
      `<a href="#${id}">${label} <span>${n}</span></a>`).join('')}</nav>`
    : '';
  const next = cro?.ideas.length
    ? `<a class="next" href="#ideas"><span><strong>${cro.ideas.length} conversion ideas</strong> follow, ranked by priority.</span><span aria-hidden="true">↓</span></a>`
    : '';

  const date = new Date(report.reviewedAt).toLocaleDateString('en-US', { dateStyle: 'long' });

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Landing page audit: ${escapeHtml(report.url)}</title>
<style>
  /* Based on the shadcn/ui neutral theme, written in plain CSS */
  :root {
    --background: oklch(1 0 0);
    --foreground: oklch(0.145 0 0);
    --card: oklch(1 0 0);
    --primary: oklch(0.205 0 0);
    --primary-foreground: oklch(0.985 0 0);
    --muted: oklch(0.97 0 0);
    --muted-foreground: oklch(0.5 0 0);
    --border: oklch(0.922 0 0);
    --ring: oklch(0.708 0 0);
    --destructive: oklch(0.577 0.245 27.325);
    --warning: oklch(0.555 0.163 48.998);
    --info: oklch(0.488 0.243 264.376);
    --accent: oklch(0.527 0.154 150.069);
    --radius: 0.625rem;
    --shadow: 0 1px 3px rgb(0 0 0 / .08), 0 1px 2px -1px rgb(0 0 0 / .08);
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  @media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
  section { scroll-margin-top: 84px; }
  body { margin: 0; background: var(--background); color: var(--foreground); font: 14px/1.6 Geist, Inter, ui-sans-serif, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  main { max-width: 880px; margin: 0 auto; padding: 40px 20px 64px; overflow-wrap: anywhere; }
  h1, h2, h3 { letter-spacing: -0.025em; line-height: 1.3; }
  h1 { margin: 0 0 4px; font-size: 1.875rem; }
  h2 { margin: 40px 0 16px; font-size: 1.25rem; }
  h3 { margin: 12px 0; font-size: 1rem; font-weight: 600; }
  h4 { margin: 16px 0 0; font-size: .875rem; font-weight: 500; }
  p { margin: 4px 0; }
  .meta, figcaption, .card h4 + p { color: var(--muted-foreground); }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin: 24px 0; }
  .stat, .card { background: var(--card); border: 1px solid var(--border); border-radius: calc(var(--radius) + 4px); }
  .stat { padding: 20px; text-transform: capitalize; font-weight: 500; }
  .stat strong { display: block; font-size: 1.875rem; font-weight: 600; font-variant-numeric: tabular-nums; }
  .stat::before { content: ""; display: block; width: 8px; height: 8px; margin-bottom: 8px; border-radius: 99px; background: var(--tone); }
  .card { padding: 24px; margin-bottom: 16px; }
  .high { --tone: var(--destructive); }
  .medium { --tone: var(--warning); }
  .low { --tone: var(--info); }
  .meta { font-size: .75rem; }
  .badge { display: inline-block; margin-right: 8px; padding: 1px 8px; border: 1px solid color-mix(in oklab, var(--tone) 30%, transparent); border-radius: 99px; background: color-mix(in oklab, var(--tone) 10%, transparent); color: var(--tone); font-weight: 500; text-transform: capitalize; }
  .shots { display: grid; grid-template-columns: 3fr 1fr; gap: 16px; align-items: start; }
  figure { margin: 0; }
  img { width: 100%; border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); }
  figcaption { font-size: .75rem; color: var(--muted-foreground); }
  .crop { margin: 12px 0; }
  .crop.mobile { max-width: 320px; }
  .filters { display: inline-flex; flex-wrap: wrap; gap: 3px; margin-bottom: 16px; padding: 3px; background: var(--muted); border-radius: var(--radius); }
  [hidden] { display: none !important; }
  button { min-height: 36px; padding: 4px 12px; border: 0; border-radius: calc(var(--radius) - 2px); background: transparent; color: var(--muted-foreground); font: inherit; font-weight: 500; text-transform: capitalize; cursor: pointer; }
  button[aria-pressed="true"] { background: var(--primary); color: var(--primary-foreground); box-shadow: var(--shadow); }
  button:disabled { opacity: .5; cursor: default; }
  button:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
  .card.note { background: var(--muted); box-shadow: none; }
  .note h4:first-child { margin-top: 0; }
  ul { margin: 4px 0; padding-left: 20px; color: var(--muted-foreground); }
  .rank { display: inline-block; margin-right: 8px; padding: 1px 8px; border-radius: 99px; background: var(--primary); color: var(--primary-foreground); font-weight: 500; }
  .needs { margin-top: 12px; padding: 10px 12px; border: 1px solid color-mix(in oklab, var(--warning) 30%, transparent); border-radius: var(--radius); background: color-mix(in oklab, var(--warning) 8%, transparent); }
  .scores { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  .chip { padding: 2px 10px; border: 1px solid var(--border); border-radius: 99px; font-size: .75rem; color: var(--muted-foreground); font-variant-numeric: tabular-nums; }
  .credit { margin: 48px 0 0; font-size: .75rem; text-align: center; color: var(--muted-foreground); opacity: .7; }
  .credit a { color: inherit; text-decoration: none; }
  .credit a:hover, .credit a:focus-visible { text-decoration: underline; }
  .lede { margin: -8px 0 16px; color: var(--muted-foreground); }
  #issues h2::before, #ideas h2::before { content: ""; display: inline-block; width: 10px; height: 10px; margin-right: 10px; border-radius: 99px; background: var(--destructive); vertical-align: 1px; }
  #issues .card { border-left: 3px solid var(--tone); }
  .jump { position: sticky; top: 12px; z-index: 10; display: flex; gap: 8px; margin: 0 0 8px; padding: 8px; overflow-x: auto; border: 1px solid var(--border); border-radius: 99px; background: color-mix(in oklab, var(--background) 85%, transparent); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); scrollbar-width: none; }
  .jump a { flex: none; }
  .jump a { padding: 4px 12px; border: 1px solid var(--border); border-radius: 99px; color: var(--muted-foreground); text-decoration: none; font-weight: 500; }
  .jump a span { margin-left: 4px; color: var(--foreground); font-variant-numeric: tabular-nums; }
  .jump a:hover, .jump a:focus-visible { background: var(--muted); }
  .jump a[aria-current]:hover, .jump a[aria-current]:focus-visible { background: var(--primary); }
  .jump a[aria-current] { border-color: var(--primary); background: var(--primary); color: var(--primary-foreground); }
  .jump a[aria-current] span { color: inherit; }
  .next { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-top: 8px; padding: 14px 20px; border: 1px dashed color-mix(in oklab, var(--accent) 50%, transparent); border-radius: calc(var(--radius) + 4px); background: color-mix(in oklab, var(--accent) 6%, transparent); color: var(--accent); text-decoration: none; }
  .next:hover, .next:focus-visible { background: color-mix(in oklab, var(--accent) 12%, transparent); }
  #ideas { margin-top: 56px; padding: 8px 24px 8px; border: 1px solid color-mix(in oklab, var(--accent) 25%, transparent); border-radius: calc(var(--radius) + 8px); background: color-mix(in oklab, var(--accent) 4%, var(--background)); }
  #ideas h2 { margin-top: 24px; color: var(--accent); }
  #ideas h2::before { background: var(--accent); }
  #ideas .card { border-color: color-mix(in oklab, var(--accent) 20%, var(--border)); }
  #ideas .card.note { background: var(--background); }
  .rank { background: var(--accent); }
  .chip strong { color: var(--foreground); font-weight: 500; }
  @media (max-width: 600px) { .shots { grid-template-columns: 1fr; } .stats { gap: 8px; } .stat { padding: 14px; } }
  @media print { .filters, .jump, .next { display: none !important; } #issues .card[hidden] { display: block !important; } .card, .stat { box-shadow: none; break-inside: avoid; } .badge, .rank, .stat::before { print-color-adjust: exact; -webkit-print-color-adjust: exact; } }
</style>
</head>
<body>
<main>
  <h1>Landing page audit</h1>
  <p>${escapeHtml(report.url)}</p>
  <p class="meta">Reviewed ${escapeHtml(date)} · AI-assisted review, verify before acting</p>
  ${prepNotes.length ? `<p class="meta">Page prepared before capture: ${prepNotes.map(escapeHtml).join(' · ')}</p>` : ''}
  <div class="stats">${stats}</div>
  ${nav}
  <h2>Summary</h2>
  <p>${escapeHtml(report.summary)}</p>
  ${shots ? `<h2>Screenshots</h2><div class="shots">${shots}</div>` : ''}
  ${section('Issues to fix', issues, 'issues', filters, 'Problems found by the review, most severe first.', next)}
  ${cro ? croSection(cro) : ''}
  ${section('To test manually', unclear, 'manual')}
  ${section('Passed', passed, 'passed')}
  <p class="credit">Built by <a href="https://github.com/benrigaud" target="_blank" rel="noopener">Ben</a></p>
</main>
<script>
  const filters = document.querySelector('.filters');
  if (filters) {
    filters.hidden = false;
    filters.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      for (const b of filters.querySelectorAll('button')) {
        b.setAttribute('aria-pressed', String(b === button));
      }
      const level = button.dataset.filter;
      for (const card of document.querySelectorAll('#issues .card')) {
        card.hidden = level !== 'all' && card.dataset.severity !== level;
      }
    });
  }

  // Mark the nav item for the section being read
  const nav = document.querySelector('.jump');
  if (nav) {
    const links = [...nav.querySelectorAll('a')];
    const targets = links.map((a) => document.querySelector(a.getAttribute('href')));
    let active = -1;
    const update = () => {
      let current = -1;
      targets.forEach((target, i) => {
        if (target && target.getBoundingClientRect().top <= 100) current = i;
      });
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) {
        current = links.length - 1;
      }
      if (current === active) return;
      active = current;
      links.forEach((a, i) => (i === current
        ? a.setAttribute('aria-current', 'true')
        : a.removeAttribute('aria-current')));
      if (current >= 0) {
        const a = links[current];
        nav.scrollTo({ left: a.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2, behavior: 'smooth' });
      }
    };
    addEventListener('scroll', update, { passive: true });
    addEventListener('resize', update);
    update();
  }
</script>
</body>
</html>`;

  await writeFile('output/report.html', html);
  console.log(`Saved output/report.html with ${issues.length} issues`);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
