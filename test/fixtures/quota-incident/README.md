# Quota-incident replay fixture (#156)

Synthetic, hand-generated corpus for the `quota-monitor` CLI — its regression
for the provider quota exhaustion of 2026-12-25 (UTC+8). **Nothing here comes
from a real transcript**: every id is a counter, every prompt is a role marker,
and the token figures are the totals the issue verified, split deterministically.

## Files

| File | Role |
|---|---|
| `build.mjs` | Deterministic builder. Expands the scenario into transcripts and provider samples under a directory you pass; exports `EXPECTED` — what the CLI must report |
| `README.md` | This file |

The transcripts are built into a temp directory by
`test/scripts/quotaMonitor.test.ts`; they are not committed.

## Scenario

| Moment (UTC+8) | What happens |
|---|---|
| 13:26:32 → 13:57:32 | window A: 387 finished calls — four session owners (workers) and two independent reviewer roles |
| 13:57:32 | provider sample: 5-hour quota 45 % |
| 14:00:10 → 14:31:10 | window B: 324 finished calls = 349 request attempts (25 repeated digests); two more requests are still in flight |
| 14:31:10 | provider sample: quota 100 % |
| 14:31:40 → … | after exhaustion: seven logical requests, 50 attempts, HTTP 429 / provider code 1308, no output |
| 14:57:00 | the observation (`--as-of`); provider model usage for the 14:00 hour: 429 calls / 124.817M tokens |
| after 14:57 | the two in-flight requests finish, one more logical request fails — visible only in a later replay |

Ten sessions cover the roles the CLI keeps apart: 4 workers, 2 reviewers (in
the same worktrees as the workers), 1 subagent transcript (with mirrored
sidechain copies in its parent), 1 orchestrator, 1 plain session, 1 AO
background task. Noise calls before window A and after the observation test the
window edges; every 50th adjacent line pair is written out of order; a few
attempt and fragment lines are duplicated.

## Usage

```bash
node test/fixtures/quota-incident/build.mjs /tmp/quota-incident
pnpm exec tsx src/cli/quotaMonitor.ts compare --root /tmp/quota-incident \
  --samples /tmp/quota-incident/samples.json \
  --a-to 2026-12-25T13:57:32 --b-to 2026-12-25T14:31:10 --minutes 31 \
  --as-of 2026-12-25T14:57:00 --tz +08:00
```

## Real and modeled

- **Real** — the carriers and their shapes as observed in Claude Code 2.1.3xx
  transcripts (`api-request` / `requestDigest`, `requestRef`, the synthetic
  `API Error: 429` line, `system/api_error`, `api-request-route`), and the totals
  in `EXPECTED`, which are the issue's verified numbers.
- **Modeled** — the per-session split, timestamps, the token distribution, the
  two in-flight requests, and the provider model-usage payload, whose shape is
  illustrative: no real sample was available when the fixture was written.
