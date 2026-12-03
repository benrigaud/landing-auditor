---
name: landing-audit
description: Audit a landing page for design problems and conversion opportunities. Use when asked to review, audit or improve a landing page, find CRO ideas, or run A/B test suggestions for a page.
---

# Landing page audit

Two passes: a design review against a checklist, then ranked conversion experiments.

## With the project scripts

From the project folder:

```bash
node audit.mjs <url> --goal="..." --audience="..." --source="..."
```

This captures the page, reviews it, proposes ideas and writes `reports/<site>/<time>/report.html`. The scripts read the rules from the files below.

## Without the scripts

Use screenshots or page text the user provides. Never claim to have seen what you were not given.

1. Review: go through `checklist.md` item by item, following `review-rules.md`. Mark each pass, issue or unclear, with evidence from what you can see.
2. Conversion ideas: follow `cro-rubric.md`. Give 5 to 8 ideas, one change each.
3. Rank ideas by score = impact x confidence / effort, each rated 1 to 5. Sort by score, then lower effort first.

## Files

- `checklist.md`: the numbered checks. One per line, `N. text`. Add or reword lines to change what is reviewed.
- `review-rules.md`: how findings are written and what counts as evidence.
- `cro-rubric.md`: the full instructions for the conversion pass.
- `prep-rules.md`: what the page preparation agent may click or hide before capture.

## Limits

- Static screenshots cannot measure load speed, layout shift or exact contrast. Mark those "unclear" and say what to test.
- Never invent testimonials, numbers, clients, guarantees or urgency.
- Ideas are hypotheses. No promised lift.
