import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { loadChecklist, loadSkillFile, orExit, toImages } from './lib.mjs';
import { z } from 'zod';

const MODEL = 'claude-sonnet-5-5';
const DRY_RUN = process.argv.includes('--dry-run'); // prepare input, skip the API call

const CHECKLIST = orExit(loadChecklist); // skills/landing-audit/checklist.md

const Review = z.object({
  summary: z.string(),
  findings: z.array(z.object({
    check: z.number().int(),
    status: z.enum(['pass', 'issue', 'unclear']),
    severity: z.enum(['high', 'medium', 'low', 'none']),
    view: z.enum(['desktop', 'mobile', 'both']),
    evidence: z.string(),
    fix: z.string(),
    element: z.string(),
    elementRole: z.enum(['issue', 'context', 'none']),
  })),
});

const SYSTEM = `You review landing pages. Evaluate every item of the checklist.

Checklist:
${CHECKLIST.map((item, i) => `${i + 1}. ${item}`).join('\n')}

Rules:
${orExit(() => loadSkillFile('review-rules.md'))}`;

async function buildContent() {
  const content = [];
  let url;
  const captures = {}; // capture time per view, so the report can match element IDs
  const elementIds = new Set();
  let imageCount = 0;
  let imageTokens = 0;

  const add = (label, images) => images.forEach((image, i) => {
    content.push({ type: 'text', text: `${label}, part ${i + 1} of ${images.length}` });
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: image.data },
    });
    imageCount++;
    imageTokens += Math.ceil(image.width / 28) * Math.ceil(image.height / 28);
  });

  for (const [view, width] of [['desktop', 1200], ['mobile', 585]]) {
    const json = `output/${view}.json`;
    if (!existsSync(json)) throw new Error(`Missing ${json}. Run capture.mjs first.`);

    const data = JSON.parse(await readFile(json, 'utf8'));
    if (url && data.url !== url) {
      throw new Error('Desktop and mobile captures are from different pages. Run capture.mjs again.');
    }
    url = data.url;
    if (!data.elements) {
      throw new Error('This capture has no element positions. Run the new capture.mjs first.');
    }
    captures[view] = data.capturedAt;
    for (const el of data.elements) elementIds.add(el.id);

    const fold = `output/${view}-fold.png`;
    add(`${view}: first screen`, await toImages(fold, width));
    add(`${view}: full page`, await toImages(`output/${view}-full.png`, width));

    // Only use map close-ups from this run, not leftovers from an earlier page
    const started = (await stat(fold)).mtimeMs;
    for (let i = 1; i <= 2; i++) {
      const map = `output/${view}-map-${i}.png`;
      if (existsSync(map) && (await stat(map)).mtimeMs >= started) {
        add(`${view}: close-up of map ${i}`, await toImages(map, width, 1));
      }
    }

    const pageData = {
      ...data,
      pageWidth: undefined,
      elements: data.elements.map(({ id, tag, text }) => ({ id, tag, text })),
      links: data.links.slice(0, 150),
      images: data.images.slice(0, 100).map((img) => ({
        file: img.src.startsWith('data:') ? 'inline image' : img.src.split('/').pop(),
        alt: img.alt,
      })),
    };
    content.push({
      type: 'text',
      text: `${view} page data (JSON):\n${JSON.stringify(pageData)}`,
    });
  }

  content.push({ type: 'text', text: `Review this landing page: ${url}` });
  return { url, content, imageCount, imageTokens, captures, elementIds };
}

async function main() {
  const { url, content, imageCount, imageTokens, captures, elementIds } = await buildContent();
  console.log(`Prepared ${imageCount} images (about ${imageTokens} image tokens) for ${url}`);
  if (DRY_RUN) return console.log('Dry run: nothing was sent.');

  if (existsSync('.env')) process.loadEnvFile('.env');
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('Add ANTHROPIC_API_KEY to a .env file in this folder.');
  }

  console.log('Reviewing, this can take a minute or two...');
  const client = new Anthropic();
  const response = await client.messages.stream({
    model: MODEL,
    max_tokens: 20000,
    system: SYSTEM,
    messages: [{ role: 'user', content }],
    output_config: { effort: 'medium', format: zodOutputFormat(Review) },
  }).finalMessage();

  const { input_tokens, output_tokens } = response.usage;
  console.log(`Tokens used: ${input_tokens} input, ${output_tokens} output`);

  if (response.stop_reason !== 'end_turn') {
    throw new Error(`The review did not finish (stop reason: ${response.stop_reason}).`);
  }

  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const review = Review.parse(JSON.parse(text));

  const missing = CHECKLIST.map((_, i) => i + 1)
    .filter((n) => !review.findings.some((f) => f.check === n));
  if (missing.length) console.warn(`Warning: no finding for check(s) ${missing.join(', ')}`);

  const order = { high: 0, medium: 1, low: 2, none: 3 };
  const findings = review.findings
    .filter((f) => f.check >= 1 && f.check <= CHECKLIST.length)
    .sort((a, b) => order[a.severity] - order[b.severity])
    .map((f) => ({
      ...f,
      // Drop any element ID the model got wrong
      ...(elementIds.has(f.element) ? {} : { element: '', elementRole: 'none' }),
      checkText: CHECKLIST[f.check - 1],
    }));

  await writeFile('output/findings.json', JSON.stringify({
    url, model: MODEL, reviewedAt: new Date().toISOString(), captures,
    usage: { input: input_tokens, output: output_tokens },
    summary: review.summary, findings,
  }, null, 2));

  const issues = findings.filter((f) => f.status === 'issue').length;
  console.log(`Saved output/findings.json with ${issues} issues`);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
