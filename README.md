# Claude DevTools Research: GLM-5.4 cache and quota

This research case measures **subscription quota percentage**, not API dollar billing, on 25 December 2026 in the weekday peak interval (UTC+08). The account has a historical GLM Coding Max subscription purchased before the April migration and still reporting only a five-hour model window; we classify it as Legacy V1. Do not extrapolate to newer credit plans or another model/account. Official plan notice: https://docs.z.ai/devpack/notice/usage-revision .

## Recompute without spending any quota

```sh
python3 verify.py .
```

The public JSONL files contain timestamped numeric counters only, not auth credentials, prompt content, real transcript content, personal identifiers, or command arguments. `ab-start.json` includes the starting snapshot; `ab-blocks.json` records complete threshold intervals; `ab-events.jsonl` includes alignment/warm-up as well as included requests. `provider-reconciliation.json` contains the official hourly series and exact/partial reconciliation statement. `pilot-events.jsonl` preserves the earlier exploratory 40 requests, whose cumulative sum matched the provider's 40 calls / 13,597,091 tokens before A/B. The incident CSVs come from anonymized aggregates and have roles preserved but no raw transcripts.

## Protocol

- Claude Code CLI 2.1.358, GLM-5.4, low effort, `--max-turns 1`, empty tools, disabled slash commands, strict MCP config, isolated configuration and working directory. One serial worker; no concurrent AO model usage observed. Model inference used Claude Code's configured subscription endpoint, not direct paid API calls.
- A1/A2 cold: fresh native session for each request with 11,000 deterministic SHA-256 hex strings, unique seed per call. B1/B2 cached: identical-size warm-up in one native session, then short resumes so previous input is read from cache; warm-up separately recorded. Each response is requested to be exactly `OK`. Use observed token counts, never estimated character counts, and require at least 98% of input from the expected type.
- ABBA order. Align to the next integer threshold in each newly selected regime; discard alignment and warm-up. Measure the next three complete percentage-point increments. B2 starts at the end boundary of B1. Probe provider quota after each request, wait five seconds; if percentage changes, wait three seconds and confirm before the next request. The provider's hourly usage lags, so verify cumulative totals separately (the official GET API is hourly).
- Stop if total extra quota exceeds the authorized cap (16 pp), quota window changes, counter jumps by >1 point, account/model/response is inconsistent, output >100 or cache write >0, or 429/other failure occurs. The last call may take a reading to the cap, not continue beyond it. Use a single authorized account and ensure no other traffic; stop if data cannot be reconciled.
- Quota API `TOKENS_LIMIT` returned only integer `percentage` and `nextResetTime` (plus window unit/number), no fractional count. Assuming a monotonic counter, threshold overshoot is bounded by the size of the crossing request. For a completed block with S measured tokens from the first boundary to the next three points, the token/pp range is `(S - final crossing request)/Δ` to `(S + starting crossing request)/Δ`. This is a deterministic boundary uncertainty, **not** a statistical confidence interval. Savings = 1 − cold tokens/pp ÷ cached tokens/pp. Output is tiny and cache-write is zero; no independent output/cache-write coefficient is claimed.
- Provider monitor GET query follows https://github.com/zai-org/zai-coding-plugins/blob/main/plugins/glm-plan-usage/skills/usage-query-skill/scripts/query-usage.mjs .

## Outcome and protocol deviation

66 A/B requests consumed 15 pp (6% to 21%; 31,964,658 tokens). Four 3-point intervals: A1 7→10%, B1 11→14%, B2 14→17%, A2 18→21%, 13 measured requests each. A2 originally stopped at 20% after nine measured requests: call 62 returned 107 output tokens, exceeding the predefined guard of 100. After explicit approval, the run resumed in the same quota window, confirmed unchanged 20% quota and absence of AO traffic, raised the output guard to 150 for the final 1 pp, and stopped at 21% after four additional calls. No calls were duplicated or omitted. We retain A2 as a separately marked sensitivity analysis. The three original completed blocks estimate savings at +0.008%; including A2 gives +0.011%. The data do not establish mathematical equality or rule out smaller effects. Both comparisons fail to demonstrate substantial cache-read quota savings in this account and time window. All requests are preserved, including the stop-triggering request.

## Repeat the controlled experiment (opt-in; spends subscription quota)

`reproduce.py` defaults to a plan-only dry run. The public reproduction version uses only stdlib + installed Claude Code and a Coding Plan key supplied as `ZAI_API_KEY` in the process environment. Never paste the key into issue comments or the generated data. Use a dedicated test window and ensure no other calls during the test. The script refuses an uninitialized window rather than silently sending extra requests: perform a separately documented minimal warm-up and capture quota baseline if needed.

```sh
python3 reproduce.py --help
python3 reproduce.py                   # dry run, no model usage
# Only when you explicitly want to spend your own plan quota:
python3 reproduce.py --execute --exclusive-account --max-extra-pp 16 --out trial
```

The script creates an isolated config/work directory containing synthetic transcripts; keep the numeric JSONL/snapshot files and remove the temporary synthetic transcripts after review. Do not force a 429 or try to bypass a quota restriction. It is not necessary to repeat inference to check the published results.

## DevTools audit context

Current fork examined at commit `a0f7266b2a12f569807f920918d26c85f0edde10`. Local transcript accounting reused the existing canonical request ledger and reconciled with official provider stats. The two detector bugs are recorded with synthetic repros in [#157](https://github.com/axisrow/claude-devtools/issues/157) and [#158](https://github.com/axisrow/claude-devtools/issues/158); [#156](https://github.com/axisrow/claude-devtools/issues/156) tracks per-session quota monitoring. None of those issues is automatically fixed by publishing this research.
