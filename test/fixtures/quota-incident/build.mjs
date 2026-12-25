#!/usr/bin/env node
/**
 * Synthetic replay fixture for issue #156 — the 2026-12-25 provider quota
 * exhaustion (see README.md). Hand-generated from the numbers the issue
 * verified; nothing here comes from a real transcript. No prompts beyond the
 * role markers, no credentials, no personal ids: every id is synthetic or a
 * counter.
 *
 * Usage: node build.mjs [outDir]   (default: a temp dir; prints what it built)
 * Test use: import { buildIncident, EXPECTED } — the test asserts the CLI
 * reproduces EXPECTED, so the fixture is the regression, not a snapshot.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN = 60_000;
/** provider sample: 5-hour quota 45 % */
const S1 = Date.parse('2026-12-25T05:57:32Z'); // 13:57:32 +08:00
/** provider sample: 5-hour quota 100 % */
const S2 = Date.parse('2026-12-25T06:31:10Z'); // 14:31:10 +08:00
/** the owner's observation — the corpus is replayed as it was then */
const AS_OF = Date.parse('2026-12-25T06:57:00Z'); // 14:57:00 +08:00

/** two equal windows, each ending at its quota sample */
const A = { from: S1 - 31 * MIN, to: S1 };
const B = { from: S2 - 31 * MIN, to: S2 };

/** What the CLI must report for this corpus (the issue's verified numbers). */
export const EXPECTED = {
  a: { completed: 387, attempts: 399, digests: 387, retries: 12, inputSide: 101_870_000, uncachedPlusOutput: 2_321_000 },
  // as of AS_OF: "324 distinct finished calls correspond to 349 request attempts";
  // two more requests whose attempts started inside B are still in flight
  b: {
    completed: 324,
    linkedAttempts: 349,
    attempts: 351,
    digests: 326,
    retries: 25,
    pendingAttempts: 2,
    pendingDigests: 2,
    inputSide: 111_850_000,
    uncachedPlusOutput: 1_135_000,
  },
  // [B.to, AS_OF): after exhaustion — HTTP 429 / provider code 1308, no output
  after: { completed: 0, failedAttempts: 50, failedDigests: 7 },
  // replayed later (the in-flight requests finished after B, one more digest failed)
  later: {
    asOf: '2026-12-25T08:00:00Z',
    bCompleted: 324,
    bAttempts: 351,
    bRetries: 25,
    bPending: 0,
    bLate: 2,
    afterCompleted: 7,
    afterFailedAttempts: 61,
    afterFailedDigests: 8,
  },
  provider: { calls: 429, tokens: 124_817_000, unattributed: 28 },
  minutesBetweenSamples: 33.63,
  roles: ['orchestrator', 'reviewer', 'session', 'subagent', 'worker'],
};

// --- deterministic randomness (mulberry32) -----------------------------------
const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const rand = rng(156);

/** n integer shares summing to `total` exactly (weights in [0.5, 1.5) of the mean). */
const splitTotal = (n, total) => {
  const w = Array.from({ length: n }, () => 0.5 + rand());
  const sum = w.reduce((x, y) => x + y, 0);
  const vals = w.map((x) => Math.floor((x / sum) * total));
  vals[n - 1] += total - vals.reduce((x, y) => x + y, 0);
  return vals;
};

// --- ids ----------------------------------------------------------------------
let n = 0;
const counter = (prefix, width) => () => `${prefix}${String(++n).padStart(width, '0')}`;
const nextAttempt = counter('at-', 8);
const nextMsg = counter('msg_', 10);
const nextDigest = () => ((0x5eed0000 + ++n) >>> 0).toString(16).padStart(8, '0');

const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const sid = (k) => `${String(k).padStart(8, '0')}-0000-4000-8000-00000000000a`;
const proj = (k) => `-synthetic-ao-worktrees-repo-repo-${k}`;

const WORKER_PROMPT = 'Задача: синтетическая сессия для replay-фикстуры quota-monitor';
const reviewerPrompt = (k) =>
  `Read and follow the AO review task in \`/synthetic/prompts/repo-${k}/reviewer/requests/00000000-0000-4000-8000-00000000000a/00000000-0000-4000-8000-00000000000b\``;

const SESSIONS = {
  w1: { dir: proj(101), file: `${sid(1)}.jsonl`, prompt: WORKER_PROMPT, model: 'glm-5.4' },
  r1: { dir: proj(101), file: `${sid(2)}.jsonl`, prompt: reviewerPrompt(101), model: 'glm-5.4' },
  w2: { dir: proj(102), file: `${sid(3)}.jsonl`, prompt: WORKER_PROMPT, model: 'glm-5.4' },
  r2: { dir: proj(102), file: `${sid(4)}.jsonl`, prompt: reviewerPrompt(102), model: 'glm-5.4' },
  w3: { dir: proj(103), file: `${sid(5)}.jsonl`, prompt: WORKER_PROMPT, model: 'glm-5.4' },
  sub: {
    dir: proj(103),
    file: join(sid(5), 'subagents', 'agent-0000000a.jsonl'),
    parent: sid(5),
    model: 'glm-5.4',
  },
  w4: { dir: proj(104), file: `${sid(6)}.jsonl`, prompt: WORKER_PROMPT, model: 'glm-5.4' },
  orch: {
    dir: '-synthetic-ao-worktrees-repo-orchestrator',
    file: `${sid(7)}.jsonl`,
    prompt: 'какие есть открытые ишью и PRы?',
    model: 'glm-5.4',
  },
  flash: {
    dir: '-synthetic-Projects-playground',
    file: `${sid(8)}.jsonl`,
    prompt: 'привет',
    model: 'glm-5.3-flash',
  },
  bg: {
    dir: '-synthetic-ao-background-tasks-title-7',
    file: `${sid(9)}.jsonl`,
    prompt: '<command-name>title</command-name>',
    model: 'glm-5.3-flash',
    entrypoint: 'agent-orchestrator',
  },
};

// --- line builders -------------------------------------------------------------
const base = (s, ts, extra) => ({
  ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
  sessionId: s.parent ?? s.file.split('/')[0],
  timestamp: iso(ts),
  ...extra,
});
const ZERO_USAGE = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
const usageOf = (u) => ({
  input_tokens: u.input,
  cache_read_input_tokens: u.cacheRead,
  cache_creation_input_tokens: u.cacheCreation,
  output_tokens: u.output,
});
const apiRequest = (s, ts, id, digest) =>
  base(s, ts, { type: 'api-request', id, requestDigest: digest, params: { model: s.model } });
const assistant = (s, ts, ref, msgId, u, extra = {}) =>
  base(s, ts, {
    type: 'assistant',
    requestRef: ref,
    message: { id: msgId, model: s.model, usage: usageOf(u), content: [{ type: 'text', text: 'ok' }] },
    ...extra,
  });
/** once retries are exhausted Claude Code writes one synthetic line per logical request */
const API_ERROR_429 =
  'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","code":"1308","message":"[1308][Rate limit reached for requests][synthetic]"},"request_id":"synthetic"}';
const terminalError = (s, ts) =>
  base(s, ts, {
    type: 'assistant',
    isApiErrorMessage: true,
    apiErrorStatus: '429',
    apiErrorType: 'rate_limit',
    error: 'rate_limit',
    requestId: '20261225063140synthetic',
    message: {
      id: nextMsg(),
      model: '<synthetic>',
      usage: { ...ZERO_USAGE },
      content: [{ type: 'text', text: API_ERROR_429 }],
    },
  });
/** a retried attempt (the background-task entrypoint writes these) */
const retryError = (s, ts, attempt) =>
  base(s, ts, {
    type: 'system',
    subtype: 'api_error',
    level: 'error',
    error: {
      message: '429 {"type":"error","error":{"type":"rate_limit_error","code":"1308"}}',
      status: 429,
    },
    retryInMs: 500 * attempt,
    retryAttempt: attempt,
    maxRetries: 10,
    source: 'request_retry',
  });

/** lines of one finished call: its attempts, then 2–3 streamed fragments that
 * each repeat the final usage (the last one is the final line) */
function callLines(s, c) {
  const L = [];
  const digest = nextDigest();
  const attemptIds = [];
  for (let k = c.extra; k >= 0; k -= 1) {
    const id = nextAttempt();
    attemptIds.push({ id, ts: c.t - c.latency - k * 4000 });
  }
  for (const a of attemptIds) L.push(apiRequest(s, a.ts, a.id, digest));
  const msgId = nextMsg();
  const last = attemptIds[attemptIds.length - 1].id;
  const frags = rand() < 0.5 ? 2 : 3;
  for (let f = 0; f < frags; f += 1)
    L.push(assistant(s, c.t - (frags - 1 - f) * 150, last, msgId, c.u));
  if (c.dup) {
    // a re-logged attempt line and a repeated final fragment — neither is a new event
    L.push({ ...L[0], timestamp: iso(attemptIds[0].ts + 2) });
    L.push(assistant(s, c.t + 1, last, msgId, c.u));
  }
  return L;
}

/** one logical request that never completes: N attempts of one digest, then the terminal error */
function failedDigestLines(s, firstTs, attempts, { retryLines = false, stepMs = 25_000 } = {}) {
  const digest = nextDigest();
  const L = [];
  let last = firstTs;
  for (let k = 0; k < attempts; k += 1) {
    const ts = firstTs + k * stepMs;
    last = ts;
    L.push(apiRequest(s, ts, nextAttempt(), digest));
    if (retryLines) L.push(retryError(s, ts + 1200, k + 1));
  }
  L.push(terminalError(s, last + 2000));
  return L;
}

// --- plan ----------------------------------------------------------------------
/** calls planned for a window: { sess, t (final line), extra attempts, latency, dup, usage } */
const planCalls = (sess, count, win, extras = []) => {
  // 30 s of head room keeps every attempt (t − latency − retries) inside the window
  const usable = win.to - win.from - 40_000;
  return Array.from({ length: count }, (_, i) => ({
    sess,
    t: win.from + 30_000 + ((i + 0.2 + rand() * 0.8) * usable) / count,
    extra: extras[i] ?? 0,
    latency: 2000 + Math.floor(rand() * 13_000),
    dup: i % 97 === 5,
    u: null,
  }));
};
/** side = input incl. cache, uo = uncached input + output; exact per-window totals */
const assignUsage = (calls, sideTotal, uoTotal) => {
  const sides = splitTotal(calls.length, sideTotal);
  const uos = splitTotal(calls.length, uoTotal);
  calls.forEach((c, i) => {
    const output = Math.round(uos[i] * 0.3);
    const input = uos[i] - output;
    const cacheCreation = Math.round((sides[i] - input) * 0.04);
    c.u = { input, cacheRead: sides[i] - input - cacheCreation, cacheCreation, output };
  });
};

// "before": 387 finished calls — four session owners and two independent reviewer roles
const aCalls = [
  ...planCalls('w1', 120, A, [1, 1, 1, 2, 2]),
  ...planCalls('w2', 96, A, [1, 1, 1]),
  ...planCalls('w3', 80, A),
  ...planCalls('w4', 52, A),
  ...planCalls('r1', 24, A, [1, 1]),
  ...planCalls('r2', 15, A),
];
assignUsage(aCalls, EXPECTED.a.inputSide, EXPECTED.a.uncachedPlusOutput);

// "after": 324 finished calls = 349 attempts (25 repeated digests)
const bCalls = [
  ...planCalls('w1', 70, B, [1, 1, 1, 1, 1, 1, 2, 2, 4]),
  ...planCalls('w2', 58, B, [1, 1, 1, 1, 2]),
  ...planCalls('w3', 48, B),
  ...planCalls('w4', 38, B),
  ...planCalls('r1', 43, B),
  ...planCalls('r2', 48, B),
  ...planCalls('sub', 16, B, [1, 1, 1, 1, 1]),
  ...planCalls('orch', 1, B),
  ...planCalls('flash', 2, B),
];
assignUsage(bCalls, EXPECTED.b.inputSide, EXPECTED.b.uncachedPlusOutput);

/** two logical requests whose attempts start inside B and finish only after the observation */
const lateCalls = [
  { sess: 'w1', t: AS_OF + 8 * MIN, attemptTs: B.from + 24 * MIN },
  { sess: 'r2', t: AS_OF + 8 * MIN + 30_000, attemptTs: B.from + 27 * MIN },
];
for (const c of lateCalls) {
  c.extra = 0;
  c.dup = false;
  c.latency = c.t - c.attemptTs;
  c.u = { input: 3000, cacheRead: 495_000, cacheCreation: 2000, output: 2000 };
}

/** calls outside every window: before A, and after the observation */
const EARLY = { from: Date.parse('2026-12-25T04:00:00Z'), to: Date.parse('2026-12-25T05:10:00Z') };
const noise = [
  ...['w1', 'w2', 'w3', 'w4', 'r1', 'r2'].flatMap((k) => planCalls(k, 4, EARLY)),
  ...planCalls('bg', 6, EARLY),
  ...planCalls('orch', 2, EARLY),
  ...planCalls('flash', 3, EARLY),
  ...planCalls('w1', 3, { from: Date.parse('2026-12-25T07:20:00Z'), to: Date.parse('2026-12-25T07:30:00Z') }),
  ...planCalls('flash', 2, { from: Date.parse('2026-12-25T07:30:00Z'), to: Date.parse('2026-12-25T07:40:00Z') }),
];
assignUsage(noise, 9_000_000, 400_000);

/** after exhaustion: seven logical requests, 50 attempts, no output */
const FAILED = [
  ['w1', 8],
  ['w2', 8],
  ['w3', 7],
  ['w4', 7],
  ['r1', 7],
  ['r2', 7],
  ['sub', 6],
];
const failedBySession = new Map(
  FAILED.map(([k, attempts], i) => [
    k,
    failedDigestLines(SESSIONS[k], B.to + 30_000 + i * 20_000, attempts, { retryLines: k === 'sub' }),
  ])
);
/** one more logical request after the observation — only visible in a later replay */
const lateFailed = failedDigestLines(SESSIONS.w1, AS_OF + 13 * MIN, 11, { stepMs: 30_000 });

// --- write -----------------------------------------------------------------------
const byFile = new Map();
const push = (s, lines) => {
  const key = join(s.dir, s.file);
  if (!byFile.has(key)) byFile.set(key, { s, lines: [] });
  byFile.get(key).lines.push(...lines);
};

/** identity of a session: the provider route it was observed on and the head of its first prompt */
const head = (s) => [
  { type: 'api-request-route', provider: 'customEndpoint', credential: 'token', timestamp: iso(EARLY.from - MIN) },
  ...(s.prompt
    ? [
        {
          type: 'user',
          promptSource: 'typed',
          timestamp: iso(EARLY.from - MIN + 1000),
          ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
          sessionId: s.parent ?? s.file.split('/')[0],
          message: { role: 'user', content: s.prompt },
        },
      ]
    : []),
];

for (const c of [...noise, ...aCalls, ...bCalls, ...lateCalls]) {
  const lines = callLines(SESSIONS[c.sess], c);
  push(SESSIONS[c.sess], lines);
  // the parent session mirrors its subagent's sidechain lines — copies must not double-count
  if (c.sess === 'sub')
    push(
      SESSIONS.w3,
      lines.filter((l) => l.type === 'assistant').map((l) => ({ ...l, isSidechain: true }))
    );
}
for (const [k, lines] of failedBySession) push(SESSIONS[k], lines);
push(SESSIONS.w1, lateFailed);

/**
 * Builds the corpus under `root`.
 * @returns {{ root: string, samplesPath: string }}
 */
export function buildIncident(root) {
  for (const [key, { s, lines }] of byFile) {
    mkdirSync(dirname(join(root, key)), { recursive: true });
    const sorted = [...lines].sort((x, y) => Date.parse(x.timestamp) - Date.parse(y.timestamp));
    // the transcript is append-only but not strictly time-ordered: swap every 50th adjacent pair
    for (let i = 50; i < sorted.length; i += 50) [sorted[i - 1], sorted[i]] = [sorted[i], sorted[i - 1]];
    writeFileSync(join(root, key), [...head(s), ...sorted].map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  const samplesPath = join(root, 'samples.json');
  writeFileSync(samplesPath, JSON.stringify(samples(), null, 2) + '\n');
  return { root, samplesPath };
}

/** Provider samples as the read-only monitor captures them (raw payloads with
 * a capture time). The model-usage shape is illustrative — no real sample was
 * available when the fixture was written. */
export function samples() {
  const hourStart = B.to - 31 * MIN - 10_000; // 06:00:00Z
  return [
    { sampledAt: iso(S1), source: 'ZAI', limits: [{ type: 'TOKENS_LIMIT', percentage: 45 }] },
    { sampledAt: iso(S2), source: 'ZAI', limits: [{ type: 'TOKENS_LIMIT', percentage: 100 }] },
    {
      sampledAt: iso(AS_OF),
      source: 'ZAI',
      limits: [{ type: 'TOKENS_LIMIT', percentage: 100 }],
      startTime: iso(hourStart),
      endTime: iso(hourStart + 60 * MIN),
      modelUsage: [
        {
          modelName: 'glm-5.4',
          usageDetails: [
            {
              time: '2026-12-25 14:00:00',
              calls: EXPECTED.provider.calls,
              inputTokens: EXPECTED.provider.tokens - 6_817_000,
              outputTokens: 6_817_000,
            },
          ],
        },
      ],
    },
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'quota-incident-'));
  const { samplesPath } = buildIncident(root);
  console.log(JSON.stringify({ root, samplesPath, files: byFile.size, EXPECTED }, null, 2));
}
