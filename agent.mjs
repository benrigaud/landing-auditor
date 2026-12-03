import Anthropic from '@anthropic-ai/sdk';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { launchBrowser, newViewContext, VIEWS } from './browser.mjs';
import { loadSkillFile, orExit } from './lib.mjs';

const MODEL = 'claude-sonnet-5-5';
const MAX_STEPS = 10; // model turns, a hard cap on cost and time
const url = process.argv[2];
const headless = !process.argv.includes('--headed');

const SYSTEM = orExit(() => loadSkillFile('prep-rules.md'));

const viewProp = { type: 'string', enum: ['desktop', 'mobile'] };
const TOOLS = [
  {
    name: 'click',
    description: 'Click a button or link by target ID, to close or dismiss a banner, popup or dialog.',
    input_schema: {
      type: 'object',
      properties: { view: viewProp, target: { type: 'string' } },
      required: ['view', 'target'],
    },
  },
  {
    name: 'hide',
    description: 'Hide an overlay (an o-target) that has no close or reject button.',
    input_schema: {
      type: 'object',
      properties: { view: viewProp, target: { type: 'string' } },
      required: ['view', 'target'],
    },
  },
  {
    name: 'scroll',
    description: 'Scroll down by most of a screen, or back to the top, to see if more overlays appear.',
    input_schema: {
      type: 'object',
      properties: { view: viewProp, direction: { type: 'string', enum: ['down', 'top'] } },
      required: ['view', 'direction'],
    },
  },
  {
    name: 'finish',
    description: 'Stop. Call it when both first screens are clear, or when nothing more can be done.',
    input_schema: {
      type: 'object',
      properties: { notes: { type: 'array', items: { type: 'string' } } },
      required: ['notes'],
    },
  },
];

// Runs inside the page: lists overlays and clickable items on the current screen.
// Selectors are made here, by code, so the model only ever picks IDs.
function collectTargets() {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const unique = (selector) => {
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  };
  const cssPath = (el) => {
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement;
      node = node.parentElement) {
      if (node.id && unique(`#${CSS.escape(node.id)}`)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.tagName.toLowerCase();
      const same = [...node.parentElement.children].filter((c) => c.tagName === node.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  const onScreen = (el) => {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null;
    const r = el.getBoundingClientRect();
    const seen = r.width >= 8 && r.height >= 8 && r.bottom > 0 && r.right > 0
      && r.top < innerHeight && r.left < innerWidth;
    return seen ? r : null;
  };
  const isFixed = (el) => getComputedStyle(el).position === 'fixed';
  const insideFixed = (el) => {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      if (isFixed(n)) return true;
    }
    return false;
  };

  const targets = [];
  const add = (target) => targets.push({ ...target, selector: cssPath(target.el), el: undefined });

  // Overlays: the outermost fixed-position elements, except the page's own header and nav
  for (const el of document.querySelectorAll('body *')) {
    if (targets.length >= 12) break;
    if (!isFixed(el) || (el.parentElement && insideFixed(el.parentElement))) continue;
    if (el.closest('header, nav') || el.querySelector('h1')) continue;
    const r = onScreen(el);
    if (!r || r.width * r.height < 1500) continue;
    const size = Math.round((r.width * r.height * 100) / (innerWidth * innerHeight));
    const place = r.top > innerHeight * 0.6 ? 'bottom' : r.bottom < innerHeight * 0.4 ? 'top' : 'middle';
    add({
      el, id: `o${targets.length + 1}`, kind: 'overlay',
      text: clean(el.getAttribute('aria-label') || el.innerText), detail: `${size}% of screen, ${place}`,
    });
  }

  // Clickable items, those inside overlays first
  const items = [...document.querySelectorAll(
    'button, [role="button"], a[href], input[type="button"], input[type="submit"]',
  )].map((el) => ({ el, r: onScreen(el), overlay: insideFixed(el) })).filter((x) => x.r);
  const picked = [...items.filter((x) => x.overlay).slice(0, 20),
    ...items.filter((x) => !x.overlay).slice(0, 10)];
  let n = 0;
  for (const { el, overlay } of picked) {
    const isLink = el.matches('a[href]');
    let where = '';
    if (isLink) {
      try {
        const link = new URL(el.href, location.href);
        where = link.origin === location.origin ? link.pathname + link.hash : link.origin;
      } catch { where = ''; }
    }
    add({
      el, id: `k${++n}`, kind: isLink ? 'link' : 'button',
      text: clean(el.innerText || el.value || el.getAttribute('aria-label') || el.title),
      detail: [overlay ? 'in overlay' : '', where && `to ${where}`].filter(Boolean).join(', '),
    });
  }
  return { width: innerWidth, height: innerHeight, targets };
}

// Runs inside the page: is this element safe to click?
function checkClick(selector) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, reason: 'the element is gone' };
  const link = el.closest('a[href]');
  if (link) {
    const to = new URL(link.href, location.href);
    if (to.origin !== location.origin || to.pathname !== location.pathname
      || to.search !== location.search) return { ok: false, reason: 'it is a link to another page' };
  }
  if (el.closest('form') && el.matches('button:not([type="button"]), input[type="submit"]')) {
    return { ok: false, reason: 'it would submit a form' };
  }
  return { ok: true };
}

// Runs inside the page: is this element safe to hide?
function checkHide(selector) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, reason: 'the element is gone' };
  if (el.closest('header, nav') || el.querySelector('h1')) {
    return { ok: false, reason: 'it looks like part of the page itself' };
  }
  return { ok: true };
}

async function startView(browser, name) {
  const context = await newViewContext(browser, name);
  const page = await context.newPage();
  let challenged = false;
  page.on('response', (res) => {
    if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) {
      challenged = res.headers()['cf-mitigated'] === 'challenge';
    }
  });
  await page.goto(url, { waitUntil: 'load', timeout: 45000 });
  await page.waitForTimeout(5000);
  return { name, page, blocked: challenged, targets: new Map() };
}

// Current state of one view: a screenshot and the list of targets
async function look(session, intro) {
  const { page, name } = session;
  const info = await page.evaluate(collectTargets);
  session.targets = new Map(info.targets.map((t) => [t.id, t]));
  const shot = await page.screenshot({ type: 'jpeg', quality: 70, scale: 'css' });
  const resized = await sharp(shot).resize({ width: 1000, withoutEnlargement: true })
    .jpeg({ quality: 70 }).toBuffer();
  const list = info.targets.map((t) => `${t.id} ${t.kind} "${t.text}"${t.detail ? ` (${t.detail})` : ''}`);
  return [
    { type: 'text', text: `${intro}${name} view, ${info.width}x${info.height}. Targets:\n${list.join('\n') || '(none)'}` },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: resized.toString('base64') } },
  ];
}

const text = (message) => [{ type: 'text', text: message }];
const samePage = (a, b) => a.split('#')[0] === b.split('#')[0];

async function runTool(call, sessions, actions) {
  const { view, target, direction } = call.input;
  const session = sessions[view];
  if (!session) return { content: text(`Unknown view "${view}".`), isError: true };
  if (session.blocked) {
    return { content: text(`The ${view} view is blocked by a security check. Leave it.`), isError: true };
  }
  const { page } = session;

  if (call.name === 'scroll') {
    await page.evaluate((dir) => window.scrollTo({
      top: dir === 'top' ? 0 : window.scrollY + window.innerHeight * 0.8, behavior: 'instant',
    }), direction);
    await page.waitForTimeout(1000);
    return { content: await look(session, `Scrolled ${direction}. `) };
  }

  // click and hide both act on a target from the latest list for that view
  const item = session.targets.get(target);
  if (!item) return { content: text(`No target "${target}" in the ${view} list.`), isError: true };

  if (call.name === 'hide') {
    if (item.kind !== 'overlay') {
      return { content: text('Only overlays (o-targets) can be hidden. Use click for buttons.'), isError: true };
    }
    const check = await page.evaluate(checkHide, item.selector);
    if (!check.ok) return { content: text(`Not hidden: ${check.reason}.`), isError: true };
    await page.addStyleTag({ content: `${item.selector} { display: none !important; }` });
    actions.push({ view, type: 'hide', selector: item.selector, label: item.text || 'overlay' });
    console.log(`  ${view}: hid "${item.text.slice(0, 40) || 'overlay'}"`);
    await page.waitForTimeout(500);
    return { content: await look(session, 'Hidden. ') };
  }

  if (item.kind === 'overlay') {
    return { content: text('Overlays cannot be clicked. Click a button inside one, or hide it.'), isError: true };
  }
  const check = await page.evaluate(checkClick, item.selector);
  if (!check.ok) return { content: text(`Not clicked: ${check.reason}.`), isError: true };
  const before = page.url();
  await page.locator(item.selector).first().click({ timeout: 3000 });
  await page.waitForTimeout(1000);
  if (!samePage(before, page.url())) {
    await page.goBack().catch(() => {});
    return { content: text('The click left the page, so it was undone.'), isError: true };
  }
  actions.push({ view, type: 'click', selector: item.selector, label: item.text || item.kind });
  console.log(`  ${view}: clicked "${item.text.slice(0, 40)}"`);
  return { content: await look(session, 'Clicked. ') };
}

async function main() {
  if (!url) throw new Error('Usage: node agent.mjs https://example.com [--headed]');
  if (existsSync('.env')) process.loadEnvFile('.env');
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('Add ANTHROPIC_API_KEY to a .env file in this folder.');
  }
  await mkdir('output', { recursive: true });

  console.log('Opening the page on desktop and mobile...');
  const browser = await launchBrowser(headless);
  try {
    const sessions = {};
    await Promise.all(Object.keys(VIEWS).map(async (name) => {
      sessions[name] = await startView(browser, name);
    }));

    const first = [{ type: 'text', text: `Prepare this page for screenshots: ${url}` }];
    for (const name of Object.keys(VIEWS)) {
      if (sessions[name].blocked) {
        first.push({ type: 'text', text: `${name} view: blocked by a security check. Leave it.` });
      } else {
        first.push(...await look(sessions[name], ''));
      }
    }

    const client = new Anthropic();
    const messages = [{ role: 'user', content: first }];
    const actions = [];
    let notes = [];
    let finished = false;
    let steps = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    console.log('Checking for popups and banners...');
    while (steps < MAX_STEPS && !finished) {
      steps++;
      const response = await client.messages.stream({
        model: MODEL,
        max_tokens: 1500,
        system: SYSTEM,
        tools: TOOLS,
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        messages,
        output_config: { effort: 'low' },
      }).finalMessage();
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;

      messages.push({ role: 'assistant', content: response.content });
      const calls = response.content.filter((b) => b.type === 'tool_use');
      if (!calls.length) break;

      const results = [];
      for (const call of calls) {
        if (call.name === 'finish') {
          finished = true;
          notes = (Array.isArray(call.input.notes) ? call.input.notes : [])
            .filter((n) => typeof n === 'string' && n.trim())
            .map((n) => n.trim().slice(0, 200)).slice(0, 8);
          results.push({ type: 'tool_result', tool_use_id: call.id, content: text('Done.') });
          continue;
        }
        let result;
        try {
          result = await runTool(call, sessions, actions);
        } catch (error) {
          result = { content: text(`The action failed: ${error.message.split('\n')[0]}`), isError: true };
        }
        results.push({
          type: 'tool_result', tool_use_id: call.id, content: result.content, is_error: result.isError,
        });
      }
      messages.push({ role: 'user', content: results });
    }

    if (!finished) {
      notes.push(`Stopped after ${MAX_STEPS} steps. Some obstructions may remain.`);
      console.warn(`Warning: stopped at the ${MAX_STEPS}-step limit`);
    }
    const blocked = Object.values(sessions).filter((s) => s.blocked).map((s) => s.name);
    if (blocked.length) notes.push(`Blocked by a security check: ${blocked.join(', ')}.`);

    await writeFile('output/prep.json', JSON.stringify({
      url, model: MODEL, createdAt: new Date().toISOString(), steps, actions, notes,
    }, null, 2));
    console.log(`Tokens used: ${inputTokens} input, ${outputTokens} output (${steps} steps)`);
    console.log(`Saved output/prep.json with ${actions.length} action${actions.length === 1 ? '' : 's'}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
