import { chromium, devices } from 'playwright';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

export const VIEWS = {
  desktop: { viewport: { width: 1440, height: 900 } },
  // 2x keeps long mobile screenshots under Chrome's height limit
  mobile: { ...devices['iPhone 13'], deviceScaleFactor: 2 },
};

// Installed Google Chrome plays more video formats (such as H.264) than bundled Chromium
export function launchBrowser(headless = true) {
  return chromium.launch({ channel: 'chrome', headless })
    .catch(() => chromium.launch({ headless }));
}

export function newViewContext(browser, name) {
  return browser.newContext({
    ...VIEWS[name],
    defaultBrowserType: undefined,
    reducedMotion: 'reduce', // many sites then show content without scroll animations
  });
}

// output/prep.json is written by agent.mjs. It only counts for the page it was made for.
export async function loadPrep(url) {
  if (!existsSync('output/prep.json')) return null;
  const prep = JSON.parse(await readFile('output/prep.json', 'utf8'));
  return prep.url === url ? prep : null;
}

// Repeat the agent's clicks and hides, so the capture starts from the same page state
export async function applyPrep(page, view, prep, warn = console.warn) {
  for (const action of prep.actions.filter((a) => a.view === view)) {
    try {
      if (/[{};<]|\/\*/.test(action.selector)) throw new Error('unsafe selector');
      if (action.type === 'click') {
        await page.locator(action.selector).first().click({ timeout: 3000 });
        await page.waitForTimeout(800);
      } else if (action.type === 'hide') {
        await page.addStyleTag({ content: `${action.selector} { display: none !important; }` });
      }
    } catch {
      warn(`Warning: could not repeat "${action.label}" on ${view}`);
    }
  }
}
