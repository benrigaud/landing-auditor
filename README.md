# Landing Page Auditor

> **Work in progress:** this is an early prototype. Features, output and setup may change.

A command-line tool that captures a landing page, reviews it with AI against a 10-point checklist, suggests conversion experiments and builds an HTML report.

## Requirements

- Node.js 22 or newer
- Google Chrome (optional, improves video playback)
- An Anthropic API key (reviews are billed per use)

## Setup

```bash
npm install
npx playwright install chromium
```

The AI review currently uses Claude, so other providers' keys won't work. Create a `.env` file in the project folder with your Anthropic API key:

```text
ANTHROPIC_API_KEY=your-key-here
```

Set a spending limit in the Claude Console. Never commit `.env`.

## Use without the terminal

Double-click **Landing Auditor.app** in the project folder (macOS). It starts a small local server and opens the tool in your browser. Fill in the page address, press **Run audit**, and watch the progress. The report opens with one click, and past audits are listed on the same page.

- First time: paste your API key into the page. It is saved in `.env`, like the manual setup.
- If macOS says the app can't be opened, right-click it and choose **Open** once.
- Keep the app inside the project folder. To start it from the Dock, drag the app there.
- Everything runs on your computer, and only this computer can reach the page.
- Press **Quit app** at the bottom of the page to stop the server. Problems are logged in `app.log`.

Without the app, start the same page with `node app.mjs`.

## Usage

```bash
node audit.mjs https://example.com
```

This captures the page, reviews it, suggests conversion ideas and builds the report. On macOS, the report opens automatically.

| Option | Description |
| --- | --- |
| `--headed` | Show the browser during capture, which can help maps render |
| `--dry-run` | Capture and prepare the input without calling the API |
| `--skip-cro` | Leave out the conversion ideas, which skips the second API call |
| `--agent` | Clear cookie banners, popups and chat widgets before capturing (see below) |

### Page preparation agent

Popups and banners can cover the page in screenshots. With `--agent`, Claude opens the page on desktop and mobile first and clears what is in the way, using four tools: `click`, `hide`, `scroll` and `finish`.

- It picks targets by ID from a list the code builds, so it never writes selectors.
- It never submits forms, follows links to other pages or accepts terms. Unsafe clicks are refused and undone.
- It prefers "reject" or close on cookie banners, and hides overlays that cannot be closed.
- It stops after 10 steps. The token count is printed.
- It saves `output/prep.json`. The capture repeats the same clicks, and the report lists what was done.

It is one extra API call sequence per run, so it is off by default. Run it alone with `node agent.mjs https://example.com`, then `node capture.mjs https://example.com --prep`.

### Context for conversion ideas

All optional. The more you provide, the more specific the ideas:

```bash
node audit.mjs https://example.com \
  --goal="Get contact requests" \
  --audience="Hotel owners in Santo Domingo" \
  --source="Google Ads" \
  --visitors=3000 \
  --conversion=2.5
```

| Option | Description |
| --- | --- |
| `--goal` | What a visitor should do, such as a lead, sale or booking. Inferred from the page if missing |
| `--audience` | Who the page is for |
| `--source` | Where visitors come from, so the headline can be checked against it |
| `--visitors` | Monthly visitors to the page, used to estimate how long an A/B test would take |
| `--conversion` | Current conversion rate in percent, such as `2.5` |

Use `=` with no spaces around it, and quotes around values with spaces.

## Output

Each run is saved in its own folder:

```text
reports/<site-and-path>/<date_time>/output/
```

| File | Content |
| --- | --- |
| `report.html` | Shareable single-file report |
| `findings.json` | Review results |
| `cro.json` | Conversion ideas with scores and test notes |
| `prep.json` | What the page preparation agent did, with `--agent` |
| `desktop.json`, `mobile.json` | Page content and element positions |
| `*-fold.png` | First screen |
| `*-full.png` | Full page |
| `*-map-N.png` | Google Maps close-ups, when present |

## Report

- Summary and issue counts
- Issues filtered by high, medium or low severity
- Cropped screenshots that highlight the related element, when available
- Conversion ideas ranked by priority, each with a hypothesis, change to test, metric and impact, confidence and effort scores
- Manual tests and passed checks

## Checklist

1. The headline says what is offered and for whom.
2. The main call to action is visible without scrolling on mobile and desktop.
3. Call-to-action labels are specific and consistent.
4. Visual hierarchy leads from headline to benefit to action.
5. Benefits are concrete, not generic claims.
6. Proof such as testimonials, clients or numbers sits near key decisions.
7. Mobile has no overflow, tiny text or crowded tap targets.
8. Text contrast, alt text and form labels meet basic accessibility needs.
9. Forms ask only for necessary information.
10. The main content loads quickly and does not shift.

## Rules as a skill

The checklist and the instructions for both AI passes live in `skills/landing-audit/`, not in the code:

| File | What it controls |
| --- | --- |
| `checklist.md` | The numbered checks (`N. text`, one per line). Edit to change what is reviewed. |
| `review-rules.md` | How findings are written and what counts as evidence. |
| `cro-rubric.md` | Instructions for the conversion ideas pass. |
| `prep-rules.md` | Instructions for the page preparation agent. |
| `SKILL.md` | Describes the audit so Claude can follow it without the scripts. |

Edit these files and run the audit again. A missing file stops the run with a clear error. The README checklist above is a copy, so update it if you change `checklist.md`.

## Testing and tuning

`eval.mjs` checks how well the audit works, so you can change the rules and see whether results improve.

```bash
node eval.mjs score                      # check every saved run in reports/
node eval.mjs run --label=baseline       # audit every page in eval/sites.txt and save the scores
node eval.mjs compare baseline tuned     # show what changed between two labeled runs
```

`run` accepts the same options as `audit.mjs`, such as `--agent`, `--skip-cro` and `--goal=...`.

What it checks:

- **Coverage:** both views captured, all 10 checks answered, 5 to 8 conversion ideas.
- **Balance:** a review where almost everything is an issue, or nothing is, or too much is "unclear".
- **Evidence:** share of issues and ideas that point to an element in the screenshot.
- **Rule breaks:** percentage lifts, fake urgency, and ideas that need real testimonials or logos without a "Needs from you" note.
- **Consistency:** when a page has several runs, how many checks get the same result every time, and which ones change.
- **Cost:** tokens per run.

The flags are warnings, not verdicts. They find runs worth opening in the report.

Tuning loop:

1. Put 4 to 6 pages you know well in `eval/sites.txt`. Mix simple, long, form and popup pages.
2. Run `node eval.mjs run --label=baseline`.
3. Change one thing in `skills/landing-audit/`, such as how a check is judged.
4. Run again with a new label, then `compare`. Keep the change only if flags drop and the report still reads right.

## Running steps separately

The scripts read and write `output/` in the current folder.

```bash
node capture.mjs https://example.com
node review.mjs
node cro.mjs --goal="Get contact requests"
node report.mjs
```

Run the review and conversion ideas again after every new capture. These runs overwrite earlier files.

## Privacy

The review and the conversion ideas send screenshots, page text and links to the Claude API. Only audit pages you're allowed to share.

## Limitations

- Audits one public page at a time.
- Pages showing a Cloudflare challenge are skipped.
- Mobile is emulated, not tested on a real device.
- Some lazy content, videos, maps or carousel slides may not appear.
- Speed, layout shift and exact contrast are not measured.
- Findings are AI-generated. Verify them before acting or sharing.
- Conversion ideas are hypotheses, not predictions. The test duration estimate is rough and assumes one test at a time.

## Roadmap

- [x] Capture
- [x] AI review
- [x] HTML report
- [x] Single audit command
- [x] CRO suggestions
- [x] Agent loop (page preparation)
- [x] Local app (no terminal)
- [x] Skills (checklist and CRO rubric as Markdown files, usable from Claude)
- [x] Testing and tuning (evaluation script; tuning is ongoing)
- [ ] Web version
