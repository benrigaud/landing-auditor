import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), 'skills', 'landing-audit');

// Read a rule file from skills/landing-audit/
export function loadSkillFile(name) {
  try {
    return readFileSync(join(SKILL_DIR, name), 'utf8').trim();
  } catch {
    throw new Error(`Missing skills/landing-audit/${name}`);
  }
}

// Run a rule-file loader at startup and print a short message instead of a stack trace
export function orExit(load) {
  try {
    return load();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

// checklist.md: lines like "1. Text". Anything else is ignored.
export function loadChecklist() {
  const items = loadSkillFile('checklist.md')
    .split('\n')
    .map((line) => line.match(/^\d+\.\s+(.+)$/)?.[1].trim())
    .filter(Boolean);
  if (!items.length) throw new Error('skills/landing-audit/checklist.md has no numbered checks');
  return items;
}


// Resize a screenshot and cut tall ones into slices the model can read
export async function toImages(path, width, maxSlices = 8) {
  const { data, info } = await sharp(path)
    .resize({ width, withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true });

  const total = Math.ceil(info.height / 1600);
  if (total > maxSlices) {
    console.warn(`Warning: ${path} is very long; only the first ${maxSlices} slices are used`);
  }

  const images = [];
  for (let i = 0; i < Math.min(total, maxSlices); i++) {
    const top = i * 1600;
    const height = Math.min(1600, info.height - top);
    const jpeg = await sharp(data)
      .extract({ left: 0, top, width: info.width, height })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
    images.push({ data: jpeg.toString('base64'), width: info.width, height });
  }
  return images;
}

export const CONTEXT_USAGE = '--goal="..." --audience="..." --source="..." --visitors=N --conversion=N';

// Reads the optional business context from the command line.
// Flags listed in `allowed` belong to the calling script and are skipped.
export function parseContext(args, allowed = []) {
  const context = {};
  const errors = [];
  const text = ['goal', 'audience', 'source'];
  const numbers = {
    visitors: (n) => n > 0,
    conversion: (n) => n > 0 && n < 100,
  };

  for (const arg of args) {
    if (!arg.startsWith('--')) continue;
    const [name, ...rest] = arg.slice(2).split('=');
    if (allowed.includes(name)) continue;

    const value = rest.join('=').trim();
    if (!text.includes(name) && !(name in numbers)) {
      errors.push(`Unknown option --${name}`);
    } else if (!value) {
      errors.push(`Use --${name}=value, with no space around the equals sign`);
    } else if (text.includes(name)) {
      context[name] = value.slice(0, 300);
    } else if (!Number.isFinite(Number(value)) || !numbers[name](Number(value))) {
      errors.push(name === 'conversion'
        ? '--conversion must be a percentage between 0 and 100, such as 2.5'
        : '--visitors must be a positive number, such as 3000');
    } else {
      context[name] = Number(value);
    }
  }
  return { context, errors };
}

// Rough answer to "can this page support an A/B test?" (95% confidence, 80% power)
export function testingNote({ visitors, conversion } = {}) {
  if (visitors && conversion) {
    const p = conversion / 100;
    const perVariant = Math.ceil((400 * (1 - p)) / p); // detects a 20% relative change
    const weeks = (2 * perVariant) / (visitors / 4.345);
    const duration = weeks < 1 ? 'under a week' : `about ${Math.ceil(weeks)} weeks`;
    const reliable = weeks <= 8;
    return {
      reliable,
      text: `At ${visitors.toLocaleString('en-US')} visitors a month and a ${conversion}% conversion rate, `
        + `spotting a 20% relative change takes about ${perVariant.toLocaleString('en-US')} visitors per variant, `
        + `${duration} per test. Smaller changes take much longer. `
        + (reliable
          ? 'This is a rough estimate, and each idea needs its own test.'
          : 'That is too slow for reliable A/B tests: treat these ideas as judgment calls, '
            + 'ship the clearest ones and compare results before and after.'),
    };
  }
  if (visitors) {
    return {
      reliable: null,
      text: `About ${visitors.toLocaleString('en-US')} visitors a month. Add --conversion=N `
        + 'to estimate how long a test would take.',
    };
  }
  return {
    reliable: null,
    text: 'No traffic data was provided, so test reliability is unknown. A common minimum is a few hundred '
      + 'conversions per variant; on lower-traffic pages, treat these ideas as judgment calls.',
  };
}
