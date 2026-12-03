import { applyPrep, launchBrowser, loadPrep, newViewContext, VIEWS } from './browser.mjs';
import { mkdir, writeFile } from 'node:fs/promises';

const url = process.argv[2];
if (!url) {
  console.error('Usage: node capture.mjs https://example.com');
  process.exit(1);
}

// Scroll in small steps, bring each image into view, and wait for it to load
async function loadLazyContent(page) {
  for (let i = 0; i < 100; i++) {
    const atBottom = await page.evaluate(() => {
      window.scrollBy({ top: window.innerHeight / 2, behavior: 'instant' });
      return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    });
    await page.waitForTimeout(300);
    if (atBottom) break;
  }

  // Catches images inside carousels or inner scrolling areas
  for (const img of await page.locator('img:visible').all()) {
    await img.evaluate((el) => {
      el.loading = 'eager';
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    }, null, { timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(100);
  }

  // Give embedded content such as maps time to load
  for (const frame of await page.locator('iframe:visible').all()) {
    await frame.evaluate((el) => {
      el.loading = 'eager';
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    }, null, { timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(2000);
  }

  await page.waitForFunction(() =>
    [...document.images]
      .filter((i) => i.checkVisibility())
      .every((i) => i.complete),
    null, { timeout: 15000 },
  ).catch(() => warn('Warning: some images did not finish loading'));

  await page.evaluate(() => {
    for (const el of document.querySelectorAll('*')) {
      if (el.scrollTop || el.scrollLeft) el.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  });
  await page.waitForTimeout(1500);
}

// List visible elements with an ID and position, so findings can point to them
async function collectElements(page, prefix) {
  return page.evaluate((idPrefix) => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const pageWidth = document.documentElement.scrollWidth;
    const selector = 'header, nav, section, footer, form, h1, h2, h3, h4, p, li, '
      + 'a[href], button, [role="button"], label, input:not([type="hidden"]), '
      + 'textarea, select, img, video, iframe';
    const elements = [];

    for (const el of document.querySelectorAll(selector)) {
      if (elements.length >= 300) break;
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + window.scrollX;
      const y = r.top + window.scrollY;
      // Skip tiny items and off-screen carousel slides
      if (r.width < 8 || r.height < 8 || x + r.width <= 0 || x >= pageWidth) continue;

      const isBlock = el.matches('header, nav, section, footer, form');
      const label = el.getAttribute('aria-label') || el.getAttribute('alt')
        || el.getAttribute('placeholder')
        || (isBlock ? el.querySelector('h1, h2, h3')?.innerText || el.id : el.innerText);

      elements.push({
        id: `${idPrefix}${elements.length + 1}`,
        tag: el.tagName.toLowerCase(),
        text: clean(label),
        box: {
          x: Math.round(x),
          y: Math.round(y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      });
    }
    return { pageWidth, elements };
  }, prefix);
}

await mkdir('output', { recursive: true });
// Animated status line, so you can see the capture is still working
let spinner;
function clearLine() {
  if (process.stdout.isTTY) process.stdout.write('\r\x1b[K');
}
function stopStatus() {
  clearInterval(spinner);
  clearLine();
}
function status(text) {
  stopStatus();
  if (!process.stdout.isTTY) return console.log(`${text}...`);
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  const start = Date.now();
  let i = 0;
  const draw = () => {
    clearLine();
    const seconds = Math.floor((Date.now() - start) / 1000);
    process.stdout.write(`${frames[i++ % frames.length]} ${text}... ${seconds}s`);
  };
  draw();
  spinner = setInterval(draw, 100);
}
function warn(message) {
  clearLine();
  console.warn(message);
}

// Add --headed to watch the browser; maps sometimes render only this way
const headless = !process.argv.includes('--headed');

status('Starting browser');

const browser = await launchBrowser(headless);

// With --prep, repeat the clicks and hides that agent.mjs found for this page
const prep = process.argv.includes('--prep') ? await loadPrep(url) : null;
if (process.argv.includes('--prep') && !prep) {
  warn('No page preparation found for this address, capturing the page as it is');
}

// Wait until visible videos are playing, or give up after 15 seconds
async function waitForVideos(page) {
  await page.waitForFunction(() =>
    [...document.querySelectorAll('video')]
      .filter((v) => v.checkVisibility())
      .every((v) => v.readyState >= 3 && (!v.autoplay || v.currentTime > 0.5)),
    null, { timeout: 15000 },
  ).catch(() => warn('Warning: a video did not load in time'));
}

try {
  for (const name of Object.keys(VIEWS)) {
    const context = await newViewContext(browser, name);
    const page = await context.newPage();
    // Remember whether the latest page response was a Cloudflare challenge
    let challenged = false;
    page.on('response', (res) => {
      if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) {
        challenged = res.headers()['cf-mitigated'] === 'challenge';
      }
    });

    status(`${name}: loading page`);
    await page.goto(url, { waitUntil: 'load', timeout: 45000 });
    await page.waitForTimeout(5000);

    if (challenged) {
      warn(`Skipped ${name}: blocked by a security check, so it can't be audited`);
      await context.close();
      continue;
    }

    if (prep) {
      status(`${name}: clearing popups and banners`);
      await applyPrep(page, name, prep, warn);
    }

    status(`${name}: waiting for videos`);
    await waitForVideos(page);

    // First screen only: what visitors see before scrolling
    await page.screenshot({ path: `output/${name}-fold.png` });

    status(`${name}: scrolling to load content`);
    // Visit the whole page so lazy images load, then return to the top
    await loadLazyContent(page);
    status(`${name}: taking full-page screenshot`);
    // Chrome repeats content in screenshots taller than about 16,000 pixels
    const tooTall = await page.evaluate(
      () => document.documentElement.scrollHeight * window.devicePixelRatio > 16000,
    );
    await page.screenshot({
      path: `output/${name}-full.png`,
      fullPage: true,
      scale: tooTall ? 'css' : 'device',
    });

    // Record where elements are, matching the full-page screenshot just taken
    const layout = await collectElements(page, name[0]);

    status(`${name}: capturing maps and saving data`);
    // Separate close-up of each map, taken while it is on screen
    const maps = page.locator(
      'iframe[src*="google.com/maps"]:visible, iframe[src*="maps.google."]:visible',
    );
    for (const [i, map] of (await maps.all()).entries()) {
      try {
        await map.scrollIntoViewIfNeeded({ timeout: 5000 });
        await page.waitForTimeout(3000);
        await map.screenshot({ path: `output/${name}-map-${i + 1}.png`, timeout: 10000 });
      } catch {
        warn(`Warning: could not capture map ${i + 1}`);
      }
    }
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));

    const data = await page.evaluate(() => {
      const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const visible = (el) => el.checkVisibility({ visibilityProperty: true });
      const all = (selector) => [...document.querySelectorAll(selector)];
      return {
        title: document.title,
        headings: all('h1, h2, h3').filter(visible)
          .map((h) => ({ level: h.tagName, text: clean(h.innerText) })),
        buttons: all('button, [role="button"], input[type="submit"]').filter(visible)
          .map((b) => clean(b.innerText || b.value || b.getAttribute('aria-label'))),
        links: all('a[href]').filter(visible)
          .map((a) => ({ text: clean(a.innerText || a.getAttribute('aria-label')), href: a.href })),
        images: all('img').map((i) => ({ src: i.currentSrc || i.src, alt: i.getAttribute('alt') })),
      };
    });

    const capturedAt = new Date().toISOString();
    await writeFile(
      `output/${name}.json`,
      JSON.stringify({ url, capturedAt, ...data, ...layout }, null, 2),
    );
    stopStatus();
    console.log(`✓ Captured ${name}`);
    await context.close();
  }
} finally {
  stopStatus();
  await browser.close();
}
