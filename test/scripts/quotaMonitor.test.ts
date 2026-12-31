import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRequestLedger, inputSideTokens } from '../../scripts/turn-accounting.mjs';
import {
  classifyRole,
  type CompareResult,
  type Report,
  type Role,
  type Tz,
  errorKey,
  formatLocal,
  makeBucketer,
  parseQuotaMonitorArgs,
  parseTime,
  parseTz,
  run,
  tzOffsetMs,
} from '../../src/cli/quotaMonitor';
import {
  parseSamplesText,
  reconcile,
  sampleDeltas,
  usageTotals,
} from '../../src/cli/quotaProvider';
import { buildIncident, EXPECTED } from '../fixtures/quota-incident/build.mjs';

// =============================================================================
// helpers — synthetic transcripts in the Claude Code 2.1.3xx carrier format
// =============================================================================

/** 14:00:00 +08:00 */
const T0 = Date.parse('2026-12-25T06:00:00Z');
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();
const TZ = parseTz('+08:00')!;
/** well after every synthetic event — the default "now" of a run */
const NOW = Date.parse('2026-12-25T12:00:00Z');

const usage = (input: number, cacheRead: number, cacheCreation: number, output: number) => ({
  input_tokens: input,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheCreation,
  output_tokens: output,
});
const attempt = (s: number, id: string, digest: string, model = 'glm-5.4') => ({
  type: 'api-request',
  id,
  requestDigest: digest,
  timestamp: at(s),
  params: { model },
});
const completion = (
  s: number,
  ref: string,
  msgId: string,
  u: ReturnType<typeof usage>,
  extra = {}
) => ({
  type: 'assistant',
  timestamp: at(s),
  requestRef: ref,
  message: { id: msgId, model: 'glm-5.4', usage: u, content: [{ type: 'text', text: 'ok' }] },
  ...extra,
});
/** what Claude Code writes once retries are exhausted */
const terminal429 = (s: number) => ({
  type: 'assistant',
  timestamp: at(s),
  isApiErrorMessage: true,
  apiErrorStatus: '429',
  message: {
    id: `err-${s}`,
    model: '<synthetic>',
    usage: usage(0, 0, 0, 0),
    content: [{ type: 'text', text: 'API Error: 429 {"error":{"code":"1308","message":"x"}}' }],
  },
});
const retry429 = (s: number) => ({
  type: 'system',
  subtype: 'api_error',
  timestamp: at(s),
  error: { status: 429, message: '429 {"error":{"code":"1308"}}' },
  retryInMs: 500,
});
/** a terminal error of another kind — tells apart from the 429 carriers */
const terminal503 = (s: number) => ({
  type: 'assistant',
  timestamp: at(s),
  isApiErrorMessage: true,
  apiErrorStatus: '503',
  message: {
    id: `err503-${s}`,
    model: '<synthetic>',
    usage: usage(0, 0, 0, 0),
    content: [{ type: 'text', text: 'API Error: 503 overloaded' }],
  },
});

const roots: string[] = [];
const tmpRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-monitor-'));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const write = (root: string, rel: string, lines: unknown[]): void => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};

async function exec(
  argv: string[],
  nowMs = NOW
): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await run(parseQuotaMonitorArgs(argv), {
    nowMs,
    stdout: (s) => {
      out += `${s}\n`;
    },
    stderr: (s) => {
      err += `${s}\n`;
    },
  });
  return { code, out, err };
}

const PROJ = '-Users-synthetic-proj';
const buckets = async (root: string, extra: string[] = [], nowMs = NOW): Promise<Report> => {
  const r = await exec(
    [
      'buckets',
      '--root',
      root,
      '--from',
      '2026-12-25T14:00:00',
      '--to',
      '2026-12-25T14:30:00',
      '--tz',
      '+08:00',
      '--json',
      ...extra,
    ],
    nowMs
  );
  expect(r.err).toBe('');
  expect(r.code).toBe(0);
  return JSON.parse(r.out) as Report;
};

// =============================================================================
// scan semantics
// =============================================================================

describe('quota-monitor scan — attempts, digests, ledger dedup', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  const ordered = [
    // one request, three streamed fragments that repeat the usage — billed once, final counts win
    attempt(5, 'a1', 'd1'),
    completion(20, 'a1', 'm1', usage(100, 1000, 50, 10)),
    completion(30, 'a1', 'm1', usage(100, 1200, 50, 20)),
    // one logical request, two attempts: the first digest is a retry
    attempt(300, 'a2', 'd2'),
    attempt(304, 'a3', 'd2'),
    completion(310, 'a3', 'm2', usage(30, 2000, 100, 40)),
    // a request that straddles the 14:10 bucket edge
    attempt(590, 'a4', 'd4'),
    completion(599, 'a4', 'm4', usage(1, 500, 0, 2)),
    completion(601, 'a4', 'm4', usage(1, 700, 0, 5)),
  ];
  const file = `${SID}.jsonl`;

  it('bills fragments once (canon ledger), counts attempts by request time, retries by digest', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), ordered);
    const r = await buckets(root);
    expect(r.totals).toMatchObject({
      completed: 3,
      linked: 3,
      attempts: 4,
      digests: 3,
      retries: 1,
      linkedAttempts: 4,
      failedAttempts: 0,
      pendingAttempts: 0,
      cacheRead: 3900,
      cacheCreation: 150,
      input: 131,
      output: 65,
      inputSide: 4181,
      uncachedPlusOutput: 196,
    });
    // attempt → final line: 25 s, 6 s, 11 s
    expect(r.totals.latency).toEqual({ p50: 11_000, p95: 23_600, max: 25_000 });
    expect(r.gaps).toEqual({
      unlinkedCalls: 0,
      dupAttemptLines: 0,
      unlinkedErrors: 0,
      disorderedFiles: 0,
    });
    expect(r.events).toEqual([]);
  });

  it('a request straddling a bucket edge is one call, in the bucket of its final line', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), ordered);
    const r = await buckets(root);
    expect(r.buckets.map((b) => b.local)).toEqual([
      '2026-12-25 14:00',
      '2026-12-25 14:10',
      '2026-12-25 14:20',
    ]);
    // 14:00 bucket: m1, m2 finish; all four attempts were sent there
    expect(r.buckets[0]).toMatchObject({ completed: 2, attempts: 4, digests: 3, partial: false });
    // 14:10 bucket: m4 finishes; its attempt belongs to the previous bucket
    expect(r.buckets[1]).toMatchObject({ completed: 1, attempts: 0, digests: 0 });
    expect(r.buckets[2]).toMatchObject({ completed: 0, attempts: 0 });
  });

  it('missing events: an attempt without completion is pending, a completion without attempt is a carrier gap', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), [
      attempt(10, 'a9', 'd9'),
      completion(15, 'a1', 'm1', usage(1, 10, 0, 1)),
    ]);
    const r = await buckets(root, [], T0 + 20 * 60_000); // "now" is 20 min later → the attempt is stale
    expect(r.totals).toMatchObject({
      completed: 1,
      linked: 0,
      attempts: 1,
      digests: 1,
      pendingAttempts: 1,
      pendingDigests: 1,
    });
    expect(r.gaps.unlinkedCalls).toBe(1);
    expect(r.events.map((e) => e.type)).toEqual(['stale_attempt', 'carrier_gap']);
    // a fresh attempt (< --stale-minutes) raises nothing
    const fresh = await buckets(root, [], T0 + 60_000);
    expect(fresh.events.map((e) => e.type)).toEqual(['carrier_gap']);
  });

  it('a retry event between a failed attempt and its successful retry explains the failed attempt, nothing else', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), [
      // a request that had already completed when the later errors were written
      attempt(100, 'x1', 'dx'),
      completion(110, 'x1', 'mx', usage(1, 10, 0, 1)),
      // a request that failed for another reason — keeps its own status
      attempt(200, 'y1', 'dy'),
      terminal503(210),
      // failed attempt → retry event → successful retry of the same digest
      attempt(300, 'a2', 'd2'),
      retry429(301),
      attempt(304, 'a3', 'd2'),
      completion(310, 'a3', 'm2', usage(30, 2000, 100, 40)),
      // a request that never completes
      attempt(600, 'f1', 'e1'),
      terminal429(650),
    ]);
    const r = await buckets(root, ['--fail-attempts', '1']);
    // "done" is judged at the moment of the error, not over the whole file —
    // otherwise the retry event is unlinked, or lands on dy and rewrites its key
    expect(r.gaps.unlinkedErrors).toBe(0);
    expect(r.totals).toMatchObject({
      completed: 2,
      attempts: 5,
      digests: 4,
      retries: 1,
      linkedAttempts: 3,
      failedAttempts: 2,
      failedDigests: 2,
      retryEvents: 1,
      errors: 2,
    });
    const reasons = r.events.filter((e) => e.type === 'failed_digest').map((e) => e.reason);
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toContain('1 attempts, 503, no completed output');
    expect(reasons[1]).toContain('1 attempts, 429:1308, no completed output');
    // the minimal shape: a failed attempt, its retry event, the successful retry
    const repro = tmpRoot();
    write(repro, join(PROJ, file), [
      attempt(300, 'a2', 'd2'),
      retry429(301),
      attempt(304, 'a3', 'd2'),
      completion(310, 'a3', 'm2', usage(30, 2000, 100, 40)),
    ]);
    const minimal = await buckets(repro);
    expect(minimal.gaps.unlinkedErrors).toBe(0);
    expect(minimal.totals).toMatchObject({
      completed: 1,
      attempts: 2,
      retries: 1,
      retryEvents: 1,
      failedAttempts: 0,
    });
  });

  it('disordered lines and duplicate ids change nothing but the gap counters', async () => {
    const root = tmpRoot();
    const dup = { ...attempt(5, 'a1', 'd1'), timestamp: at(7) }; // a re-logged attempt line
    const shuffled = [
      completion(599, 'a4', 'm4', usage(1, 500, 0, 2)),
      completion(310, 'a3', 'm2', usage(30, 2000, 100, 40)),
      attempt(304, 'a3', 'd2'),
      completion(30, 'a1', 'm1', usage(100, 1200, 50, 20)),
      attempt(590, 'a4', 'd4'),
      dup,
      completion(601, 'a4', 'm4', usage(1, 700, 0, 5)),
      completion(20, 'a1', 'm1', usage(100, 1000, 50, 10)),
      attempt(300, 'a2', 'd2'),
      attempt(5, 'a1', 'd1'),
    ];
    write(root, join(PROJ, file), shuffled);
    const r = await buckets(root);
    const ref = tmpRoot();
    write(ref, join(PROJ, file), ordered);
    const baseline = await buckets(ref);
    expect(r.totals).toEqual(baseline.totals);
    expect(r.buckets.map((b) => [b.completed, b.attempts])).toEqual([
      [2, 4],
      [1, 0],
      [0, 0],
    ]);
    expect(r.gaps).toEqual({
      unlinkedCalls: 0,
      dupAttemptLines: 1,
      unlinkedErrors: 0,
      disorderedFiles: 1,
    });
    expect(r.events.map((e) => e.type)).toEqual(['ingestion_disorder']);
  });

  it('matches the canonical TypeScript ledger on mixed requestId / bare message.id shapes, in any line order', async () => {
    // GLM "partial proxy support": a head line carrying requestId next to
    // fragments that carry only message.id — a bare key map would bill it twice
    const legacy = [
      {
        type: 'assistant',
        requestId: 'r1',
        timestamp: at(1),
        message: { id: 'm1', model: 'glm-5.4', usage: usage(10, 100, 0, 5) },
      },
      {
        type: 'assistant',
        timestamp: at(2),
        message: { id: 'm1', model: 'glm-5.4', usage: usage(10, 100, 0, 5) },
      },
      {
        type: 'assistant',
        timestamp: at(3),
        message: { id: 'm1', model: 'glm-5.4', usage: usage(12, 130, 0, 8) },
      },
      // fragments BEFORE their head (file order ≠ time order)
      {
        type: 'assistant',
        timestamp: at(7),
        message: { id: 'm3', model: 'glm-5.4', usage: usage(3, 30, 0, 1) },
      },
      {
        type: 'assistant',
        requestId: 'r3',
        timestamp: at(8),
        message: { id: 'm3', model: 'glm-5.4', usage: usage(4, 40, 0, 2) },
      },
      // a keyless line is its own request
      {
        type: 'assistant',
        timestamp: at(4),
        message: { model: 'glm-5.4', usage: usage(1, 2, 3, 4) },
      },
      // a request logged twice under one requestId
      {
        type: 'assistant',
        requestId: 'r2',
        timestamp: at(5),
        message: { id: 'm2', model: 'glm-5.4', usage: usage(7, 70, 7, 9) },
      },
      {
        type: 'assistant',
        requestId: 'r2',
        timestamp: at(6),
        message: { id: 'm2', model: 'glm-5.4', usage: usage(7, 70, 7, 9) },
      },
    ];
    const sorted = [...legacy].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const ledger = createRequestLedger();
    for (const l of sorted) ledger.bill(l, inputSideTokens(l.message.usage), true);
    expect(ledger.keys).toBe(4);

    const root = tmpRoot();
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    let first: Report['totals'] | null = null;
    for (let round = 0; round < 12; round += 1) {
      const lines = [...legacy].sort(() => rnd() - 0.5);
      write(root, join(PROJ, file), lines);
      const r = await buckets(root);
      expect(r.totals.completed).toBe(ledger.keys);
      expect(r.totals.inputSide).toBe(ledger.spent);
      // no api-request carrier in this format: every call is a carrier gap, never a guessed attempt count
      expect(r.totals).toMatchObject({ linked: 0, attempts: 0, digests: 0, retries: 0 });
      expect(r.gaps.unlinkedCalls).toBe(4);
      expect(r.events.map((e) => e.type)).toContain('carrier_gap');
      if (first) expect(r.totals).toEqual(first);
      first = r.totals;
    }
  });
});

describe('quota-monitor scan — 429 / 1308, as-of, roles, subagents', () => {
  const SID = '22222222-2222-4222-8222-222222222222';
  const file = `${SID}.jsonl`;

  it('50-style exhaustion: attempts of one digest then a terminal API Error are failed, with status and provider code', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), [
      attempt(1200, 'b1', 'e1'),
      retry429(1201),
      attempt(1220, 'b2', 'e1'),
      retry429(1221),
      attempt(1240, 'b3', 'e1'),
      terminal429(1245),
    ]);
    const r = await buckets(root);
    expect(r.totals).toMatchObject({
      completed: 0,
      attempts: 3,
      digests: 1,
      retries: 2,
      failedAttempts: 3,
      failedDigests: 1,
      pendingAttempts: 0,
      errors: 1,
      retryEvents: 2,
    });
    // two retried attempts + the terminal error, all "429:1308"
    expect(r.totals.errorsByKey).toEqual({ '429:1308': 3 });
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ type: 'failed_digest', durationMs: 40_000 });
    expect(r.events[0].reason).toContain('3 attempts, 429:1308, no completed output');
    expect(r.events[0].subject).toContain(SID);
    expect(r.events[0].subject).not.toContain('API Error'); // the message text never leaves the transcript
  });

  it('--as-of replays the corpus as it was: later completions and errors are invisible', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), [
      attempt(5, 'a1', 'd1'),
      completion(900, 'a1', 'm1', usage(1, 10, 0, 1)), // finished at 14:15
      attempt(700, 'f1', 'e9'),
      terminal429(1000),
    ]);
    const cut = await buckets(root, ['--as-of', '2026-12-25T14:12:00'], NOW);
    // at 14:12 both requests existed and were in flight; the cutoff hides their outcome
    expect(cut.totals).toMatchObject({
      completed: 0,
      attempts: 2,
      pendingAttempts: 2,
      pendingDigests: 2,
      failedAttempts: 0,
      errors: 0,
    });
    // staleness is measured against the cutoff, not against today: only the 12-min-old attempt
    expect(cut.events.map((e) => e.type)).toEqual(['stale_attempt']);
    expect(cut.events[0].durationMs).toBe(11 * 60_000 + 55_000);
    const later = await buckets(root, ['--as-of', '2026-12-25T14:20:00'], NOW);
    expect(later.totals).toMatchObject({
      completed: 1,
      failedAttempts: 1,
      failedDigests: 1,
      pendingAttempts: 0,
      errors: 1,
    });
    // and a window that ends before the outcome keeps the attempts as pending-at-the-edge
    const edge = await exec([
      'buckets',
      '--root',
      root,
      '--from',
      '2026-12-25T14:00:00',
      '--to',
      '2026-12-25T14:05:00',
      '--tz',
      '+08:00',
      '--as-of',
      '2026-12-25T14:20:00',
      '--json',
    ]);
    const edgeReport = JSON.parse(edge.out) as Report;
    expect(edgeReport.totals).toMatchObject({
      completed: 0,
      attempts: 1,
      lateAttempts: 1,
      pendingAttempts: 0,
    });
  });

  it('a call that finishes after the window edge is not this window\u2019s call', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), [
      attempt(5, 'a1', 'd1'),
      completion(1810, 'a1', 'm1', usage(9, 90, 0, 9)),
    ]);
    const r = await buckets(root);
    expect(r.totals).toMatchObject({
      completed: 0,
      attempts: 1,
      lateAttempts: 1,
      digests: 1,
      linkedAttempts: 0,
    });
  });

  it('roles stay distinct and come only from what the transcript states', () => {
    const worker = ['p', 'w.jsonl'];
    expect(classifyRole(worker, 'Задача от владельца: довести PR до готовности', 'cli')).toEqual({
      role: 'worker',
      roleSource: 'prompt',
    });
    expect(classifyRole(worker, 'Реализуй issue #12', 'cli')).toEqual({
      role: 'worker',
      roleSource: 'prompt',
    });
    expect(classifyRole(worker, 'Implement the CLI slice', 'cli')).toEqual({
      role: 'worker',
      roleSource: 'prompt',
    });
    expect(
      classifyRole(
        worker,
        'Read and follow the AO review task in `/x/reviewer/requests/a/b`',
        'cli'
      )
    ).toEqual({ role: 'reviewer', roleSource: 'prompt' });
    expect(classifyRole(worker, 'ЗадачаНеЗадача', 'cli')).toEqual({
      role: 'session',
      roleSource: 'default',
    });
    expect(classifyRole(worker, 'привет', 'cli')).toEqual({
      role: 'session',
      roleSource: 'default',
    });
    expect(classifyRole(worker, null, 'agent-orchestrator')).toEqual({
      role: 'background',
      roleSource: 'entrypoint',
    });
    expect(classifyRole(['p-orchestrator', 'o.jsonl'], null, 'cli')).toEqual({
      role: 'orchestrator',
      roleSource: 'path',
    });
    expect(classifyRole(['p', 's', 'subagents', 'agent-x.jsonl'], null, 'cli')).toEqual({
      role: 'subagent',
      roleSource: 'path',
    });
  });

  it('subagent transcripts are their own rows under the parent session id; mirrored sidechain copies are skipped', async () => {
    const root = tmpRoot();
    const sub = [
      attempt(10, 's1', 'sd'),
      completion(20, 's1', 'sm', usage(5, 500, 0, 5)),
      // a request of the subagent that fails: a retried attempt, then the terminal error
      attempt(60, 'sf1', 'se'),
      retry429(61),
      terminal429(70),
    ];
    // the parent mirrors the subagent's completion and error carriers on its own
    // clock, but not its attempts — none of the copies may count a second time
    const secs = (l: { timestamp: string }): number => (Date.parse(l.timestamp) - T0) / 1000;
    const mirror = sub
      .filter((l) => l.type !== 'api-request')
      .map((l) => ({ ...l, timestamp: at(secs(l) + 5), isSidechain: true }));
    write(root, join(PROJ, file), [
      { type: 'user', timestamp: at(0), message: { role: 'user', content: 'Задача: синтетика' } },
      {
        type: 'api-request-route',
        provider: 'customEndpoint',
        credential: 'secret-token-value-0123456789',
        timestamp: at(0),
      },
      // the parent's own request, still unfinished at the cutoff
      attempt(30, 'p1', 'pd'),
      ...mirror,
    ]);
    write(root, join(PROJ, SID, 'subagents', 'workflows', 'wf_1', 'agent-x.jsonl'), sub);
    const r = await buckets(root, ['--fail-attempts', '1']);
    expect(r.totals).toMatchObject({
      completed: 1,
      attempts: 3,
      digests: 3,
      failedAttempts: 1,
      failedDigests: 1,
      retryEvents: 1,
      errors: 1,
      pendingAttempts: 1,
      pendingDigests: 1,
      cacheRead: 500,
    });
    expect(r.gaps.unlinkedErrors).toBe(0);
    const totals = (role: string): Report['sessions'][number]['totals'] | undefined =>
      r.sessions.find((s) => s.role === role)?.totals;
    expect(totals('subagent')).toMatchObject({
      completed: 1,
      failedAttempts: 1,
      errors: 1,
      retryEvents: 1,
      pendingAttempts: 0,
    });
    // the mirrored terminal error must not turn the parent's own pending request into a failed one
    expect(totals('worker')).toMatchObject({
      completed: 0,
      failedAttempts: 0,
      errors: 0,
      retryEvents: 0,
      pendingAttempts: 1,
    });
    expect(r.events.map((e) => e.type)).toEqual(['failed_digest', 'stale_attempt']);
    // the failed request is the subagent's, the stale one the parent's own
    expect(r.events[0].subject).toContain('(subagent)');
    expect(r.events[1].subject).toContain('(worker)');
    expect(
      r.sessions
        .map((s) => [s.role, s.sessionId, s.agent ?? null, s.roleSource])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])))
    ).toEqual([
      ['subagent', SID, 'agent-x', 'path'],
      ['worker', SID, null, 'prompt'],
    ]);
    // provider identity is exported only as short labels — a token-like value is redacted
    expect(r.sessions.find((s) => s.role === 'worker')?.provider).toEqual({
      provider: 'customEndpoint',
      credential: '<redacted>',
    });
  });

  it('--model narrows calls and their attempts to one model prefix', async () => {
    const root = tmpRoot();
    write(root, join(PROJ, file), [
      attempt(10, 'g1', 'gd'),
      completion(20, 'g1', 'gm', usage(1, 100, 0, 1)),
      attempt(30, 'f1', 'fd', 'glm-5.3-flash'),
      completion(40, 'f1', 'fm', usage(1, 900, 0, 1), {
        message: { id: 'fm', model: 'glm-5.3-flash', usage: usage(1, 900, 0, 1), content: [] },
      }),
    ]);
    const all = await buckets(root);
    expect(all.totals).toMatchObject({ completed: 2, attempts: 2, cacheRead: 1000 });
    const glm = await buckets(root, ['--model', 'glm-5.4']);
    expect(glm.totals).toMatchObject({ completed: 1, attempts: 1, cacheRead: 100 });
    expect(glm.sessions[0].models).toEqual(['glm-5.4']);
  });

  it('abnormal rate: a bucket far above the window median raises one event with the top contributors', async () => {
    const root = tmpRoot();
    const quiet = [attempt(10, 'q1', 'qd'), completion(20, 'q1', 'qm', usage(1, 1000, 0, 1))];
    const burst = Array.from({ length: 5 }, (_, i) => [
      attempt(700 + i, `b${i}`, `bd${i}`),
      completion(710 + i, `b${i}`, `bm${i}`, usage(1, 5_000_000, 0, 1)),
    ]).flat();
    write(root, join(PROJ, '11111111-1111-4111-8111-111111111111.jsonl'), [
      ...quiet,
      ...burst.slice(0, 2),
    ]);
    write(root, join(PROJ, file), [...quiet, ...burst.slice(2)]);
    const r = await buckets(root, ['--rate-mult', '5']);
    const rate = r.events.filter((e) => e.type === 'abnormal_rate');
    expect(rate).toHaveLength(1);
    expect(rate[0].subject).toContain('2026-12-25 14:10');
    // per bucket 14:10: four burst calls in one session, one in the other
    expect(rate[0].top.map((t) => t.value)).toEqual([20_000_004, 5_000_001]);
    expect(rate[0].top[0].role).toBe('session');
  });
});

// =============================================================================
// time zone, args, error keys
// =============================================================================

describe('quota-monitor time zone and args', () => {
  it('buckets align on the zone\u2019s wall clock', () => {
    const hour = 3_600_000;
    const sh = makeBucketer(TZ, hour);
    const before = Date.parse('2026-12-25T07:59:59Z'); // 15:59:59 +08:00
    const after = Date.parse('2026-12-25T08:00:00Z'); // 16:00:00 +08:00
    expect(sh(before)).toBe(Date.parse('2026-12-25T07:00:00Z')); // the 15:00 local bucket
    expect(sh(after)).toBe(Date.parse('2026-12-25T08:00:00Z')); // the 16:00 local bucket
    // an IANA name resolves to the same buckets
    const iana = parseTz('Asia/Shanghai')!;
    expect(makeBucketer(iana, hour)(before)).toBe(sh(before));
    // a half-hour zone: 10:59:59Z and 11:00:00Z cross a UTC hour but share the 16:00 Kolkata bucket
    const kolkata = makeBucketer(parseTz('Asia/Kolkata')!, hour);
    expect(kolkata(Date.parse('2026-12-25T10:59:59Z'))).toBe(
      kolkata(Date.parse('2026-12-25T11:00:00Z'))
    );
    expect(kolkata(Date.parse('2026-12-25T11:00:00Z'))).toBe(Date.parse('2026-12-25T10:30:00Z'));
    // and a DST zone really follows its transitions (US DST starts 2026-03-08,
    // 02:00 EST → 03:00 EDT)
    const ny = parseTz('America/New_York')!;
    expect(tzOffsetMs(ny, Date.parse('2026-03-07T12:00:00Z'))).toBe(-5 * hour);
    expect(tzOffsetMs(ny, Date.parse('2026-03-08T12:00:00Z'))).toBe(-4 * hour);
    // bucket keys around the transition: one offset per instant. The hours after
    // the switch must not be keyed by the pre-switch offset (… 07:05Z → 08:00Z).
    const nyHour = makeBucketer(ny, hour);
    expect(nyHour(Date.parse('2026-03-08T06:30:00Z'))).toBe(Date.parse('2026-03-08T06:00:00Z')); // 01:30 EST
    expect(nyHour(Date.parse('2026-03-08T07:05:00Z'))).toBe(Date.parse('2026-03-08T07:00:00Z')); // 03:05 EDT
    expect(nyHour(Date.parse('2026-03-08T10:59:59Z'))).toBe(Date.parse('2026-03-08T10:00:00Z')); // 06:59 EDT
    expect(nyHour(Date.parse('2026-03-08T11:00:00Z'))).toBe(Date.parse('2026-03-08T11:00:00Z')); // 07:00 EDT
    expect(formatLocal(ny, nyHour(Date.parse('2026-03-08T07:05:00Z')))).toBe('2026-03-08 03:00');
    // zone-local input reads the offset at that instant, not at the same digits as UTC
    expect(parseTime('2026-03-07T03:30', ny)).toBe(Date.parse('2026-03-07T08:30:00Z')); // EST
    expect(parseTime('2026-03-08T03:30', ny)).toBe(Date.parse('2026-03-08T07:30:00Z')); // EDT
  });

  it('the bucket table stays consecutive when the window crosses a DST transition', async () => {
    const root = tmpRoot();
    const callAt = (iso: string, n: number): unknown[] => [
      {
        type: 'api-request',
        id: `a${n}`,
        requestDigest: `d${n}`,
        timestamp: iso,
        params: { model: 'glm-5.4' },
      },
      {
        type: 'assistant',
        timestamp: iso,
        requestRef: `a${n}`,
        message: { id: `m${n}`, model: 'glm-5.4', usage: usage(1, 10, 0, 1), content: [] },
      },
    ];
    write(root, join(PROJ, '33333333-3333-4333-8333-333333333333.jsonl'), [
      ...callAt('2026-03-08T06:45:00Z', 1),
      ...callAt('2026-03-08T07:15:00Z', 2),
      ...callAt('2026-03-08T10:30:00Z', 3),
      ...callAt('2026-03-08T11:15:00Z', 4),
    ]);
    const r = JSON.parse(
      (
        await exec([
          'buckets',
          '--root',
          root,
          '--from',
          '2026-03-08T06:30:00Z',
          '--to',
          '2026-03-08T11:30:00Z',
          '--tz',
          'America/New_York',
          '--bucket-minutes',
          '60',
          '--json',
        ])
      ).out
    ) as Report;
    // six consecutive hour buckets from 06:00Z to 11:00Z — every call in a listed bucket
    expect(r.buckets.map((b) => [b.start, b.local, b.completed])).toEqual([
      ['2026-03-08T06:00:00.000Z', '2026-03-08 01:00', 1],
      ['2026-03-08T07:00:00.000Z', '2026-03-08 03:00', 1],
      ['2026-03-08T08:00:00.000Z', '2026-03-08 04:00', 0],
      ['2026-03-08T09:00:00.000Z', '2026-03-08 05:00', 0],
      ['2026-03-08T10:00:00.000Z', '2026-03-08 06:00', 1],
      ['2026-03-08T11:00:00.000Z', '2026-03-08 07:00', 1],
    ]);
    expect(r.buckets.reduce((s, b) => s + b.completed, 0)).toBe(r.totals.completed);
    expect(r.totals.completed).toBe(4);
  });

  it('zone-local times are read in --tz; zoned times are taken as they are', () => {
    expect(parseTime('2026-12-25T14:00:10', TZ)).toBe(Date.parse('2026-12-25T06:00:10Z'));
    expect(parseTime('2026-12-25 14:00', TZ)).toBe(Date.parse('2026-12-25T06:00:00Z'));
    expect(parseTime('2026-12-25T14:00:10+08:00', TZ)).toBe(Date.parse('2026-12-25T06:00:10Z'));
    expect(parseTime('2026-12-25T06:00:10Z', TZ)).toBe(Date.parse('2026-12-25T06:00:10Z'));
    expect(parseTime('2026-12-25', TZ)).toBe(Date.parse('2026-12-25T00:00:00Z'));
    expect(parseTime('yesterday', TZ)).toBeNull();
    expect(parseTime('2026-13-45T10:00', TZ)).toBeNull();
    expect(formatLocal(TZ, Date.parse('2026-12-25T06:31:10Z'), true)).toBe('2026-12-25 14:31:10');
    expect(parseTz('Mars/Olympus')).toBeNull();
    expect(parseTz(null)).toEqual({ name: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  it('error keys carry digits only: status and provider code', () => {
    expect(
      errorKey(
        'API Error: 429 {"type":"error","error":{"code":"1308","message":"[1308][Rate limit reached]"}}',
        '429'
      )
    ).toBe('429:1308');
    expect(errorKey('API Error: 429 {"error":{"code":"1302"}}', undefined)).toBe('429:1302');
    expect(errorKey('API Error: 503 overloaded', undefined)).toBe('503');
    expect(errorKey('API Error: Connection error.', undefined)).toBe('n/a');
    expect(errorKey('529 {"error":{"code":"-1"}} overLoaded', 503)).toBe('503'); // a non-numeric code is not a code
  });

  it('parseQuotaMonitorArgs: defaults, numeric bounds, unknown input', () => {
    expect(parseQuotaMonitorArgs([])).toMatchObject({
      command: null,
      bucketMinutes: 10,
      staleMinutes: 10,
      rateMult: 5,
      failAttempts: 3,
      top: 20,
      json: false,
    });
    const ok = parseQuotaMonitorArgs([
      'compare',
      '--a-to',
      'x',
      '--b-to',
      'y',
      '--minutes',
      '31',
      '--tz',
      '+08:00',
      '--json',
      '--model',
      'glm-5.4',
    ]);
    expect(ok).toMatchObject({
      command: 'compare',
      aTo: 'x',
      bTo: 'y',
      minutes: 31,
      tz: '+08:00',
      json: true,
      model: 'glm-5.4',
    });
    expect(parseQuotaMonitorArgs(['buckets', '--bucket-minutes', '0']).error).toContain(
      '--bucket-minutes'
    );
    expect(parseQuotaMonitorArgs(['buckets', '--minutes']).error).toContain('--minutes');
    expect(parseQuotaMonitorArgs(['--nope']).error).toContain('unknown flag');
    expect(parseQuotaMonitorArgs(['frobnicate']).error).toContain('unexpected argument');
    expect(parseQuotaMonitorArgs(['buckets', '--to']).error).toContain('--to expects a value');
  });

  it('run(): invalid input exits 1 with the reason on stderr, valid input exits 0', async () => {
    const root = tmpRoot();
    const bad = [
      [
        [
          'buckets',
          '--root',
          root,
          '--from',
          'nope',
          '--to',
          '2026-12-25T14:00:00',
          '--tz',
          '+08:00',
        ],
        "--from: cannot parse time 'nope'",
      ],
      // a malformed bound is an error, never silently replaced by a default window
      [
        ['buckets', '--root', root, '--to', 'nope', '--minutes', '31', '--tz', '+08:00'],
        "--to: cannot parse time 'nope'",
      ],
      [
        [
          'buckets',
          '--root',
          root,
          '--from',
          'nope',
          '--to',
          '2026-12-25T14:00:00',
          '--minutes',
          '31',
          '--tz',
          '+08:00',
        ],
        "--from: cannot parse time 'nope'",
      ],
      [
        [
          'buckets',
          '--root',
          root,
          '--from',
          '2026-12-25T14:00:00',
          '--to',
          'nope',
          '--tz',
          '+08:00',
        ],
        "--to: cannot parse time 'nope'",
      ],
      [
        [
          'buckets',
          '--root',
          root,
          '--from',
          '2026-12-25T14:00:00',
          '--to',
          '2026-12-25T13:00:00',
          '--tz',
          '+08:00',
        ],
        'earlier',
      ],
      [
        [
          'buckets',
          '--root',
          root,
          '--from',
          '2026-12-25T14:00:00',
          '--to',
          '2026-12-25T15:00:00',
          '--tz',
          'Mars/Olympus',
        ],
        'time zone',
      ],
      [
        [
          'compare',
          '--root',
          root,
          '--a-from',
          '2026-12-25T13:00:00',
          '--a-to',
          '2026-12-25T14:00:00',
          '--b-from',
          '2026-12-25T14:00:00',
          '--b-to',
          '2026-12-25T14:30:00',
          '--tz',
          '+08:00',
        ],
        'same length',
      ],
      [['provider', '--samples', join(root, 'missing.json')], 'cannot read'],
      [['buckets', '--root', root], 'buckets needs'],
    ] as const;
    for (const [argv, needle] of bad) {
      const r = await exec([...argv]);
      expect(r.code).toBe(1);
      expect(r.out).toBe('');
      expect(r.err).toContain(needle);
    }
    const ok = await exec(['buckets', '--root', root, '--minutes', '10', '--tz', '+08:00']);
    expect(ok.code).toBe(0);
    expect(ok.err).toBe('');
    expect(ok.out).toContain('quota-monitor buckets');
  });
});

// =============================================================================
// incident replay — the issue's verified numbers on a synthetic corpus
// =============================================================================

describe('quota-monitor — incident replay (#156)', () => {
  let root = '';
  let samplesPath = '';
  beforeAll(() => {
    root = tmpRoot();
    ({ samplesPath } = buildIncident(root));
  });

  const compare = async (...extra: string[]): Promise<CompareResult> => {
    const r = await exec([
      'compare',
      '--root',
      root,
      '--samples',
      samplesPath,
      '--a-to',
      '2026-12-25T13:57:32',
      '--b-to',
      '2026-12-25T14:31:10',
      '--minutes',
      '31',
      '--tz',
      '+08:00',
      '--json',
      ...extra,
    ]);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    return JSON.parse(r.out) as CompareResult;
  };

  it('reconciles 324 completed / 349 attempts / 25 retries, and separately 50 failed attempts / 7 digests after 429', async () => {
    const r = await compare('--as-of', '2026-12-25T14:57:00');
    const b = r.b.totals;
    expect(b.completed).toBe(EXPECTED.b.completed);
    expect(b.linkedAttempts).toBe(EXPECTED.b.linkedAttempts);
    expect(b.retries).toBe(EXPECTED.b.retries);
    expect(b.failedAttempts).toBe(0);
    // two more requests were still in flight at the observation — labeled, never guessed
    expect(b.pendingAttempts).toBe(EXPECTED.b.pendingAttempts);
    expect(b.attempts).toBe(EXPECTED.b.attempts);

    const after = r.after?.totals;
    expect(after).toMatchObject(EXPECTED.after);
    // 7 terminal errors + the 6 retried attempts of the subagent's request, all "429:1308"
    expect(after?.errorsByKey).toEqual({ '429:1308': 13 });
    expect(after?.retryEvents).toBe(6);
    expect(after?.errors).toBe(7);
    const failedEvents = r.events.filter((e) => e.type === 'failed_digest');
    expect(failedEvents).toHaveLength(7);
    expect(failedEvents.reduce((s, e) => s + Number(/(\d+) attempts/.exec(e.reason)?.[1]), 0)).toBe(
      50
    );
    expect(failedEvents.every((e) => e.reason.includes('429:1308'))).toBe(true);
    // the in-flight requests surface as stale, not as failures
    expect(r.events.filter((e) => e.type === 'stale_attempt')).toHaveLength(2);
  });

  it('compares identical 31-minute intervals: 387 → 324 completed, 101.87 → 111.85M input incl. cache, 2.321 → 1.135M uncached + output', async () => {
    const r = await compare('--as-of', '2026-12-25T14:57:00');
    expect(r.a).toMatchObject({
      fromLocal: '2026-12-25 13:26:32',
      toLocal: '2026-12-25 13:57:32',
      minutes: 31,
    });
    expect(r.b).toMatchObject({
      fromLocal: '2026-12-25 14:00:10',
      toLocal: '2026-12-25 14:31:10',
      minutes: 31,
    });
    const { a, b } = EXPECTED;
    expect(r.a.totals).toMatchObject({
      completed: a.completed,
      attempts: a.attempts,
      retries: a.retries,
      inputSide: a.inputSide,
      uncachedPlusOutput: a.uncachedPlusOutput,
    });
    expect(r.b.totals).toMatchObject({
      completed: b.completed,
      inputSide: b.inputSide,
      uncachedPlusOutput: b.uncachedPlusOutput,
    });
    expect(r.delta).toEqual({
      completedPct: -16.3,
      inputSidePct: 9.8,
      uncachedPlusOutputPct: -51.1,
    });
    // the cache counters are the ledger-deduped ones and sum back to the canon input side
    expect(r.a.totals.cacheRead + r.a.totals.cacheCreation + r.a.totals.input).toBe(a.inputSide);
    expect(r.a.totals.input + r.a.totals.output).toBe(a.uncachedPlusOutput);
    expect(
      [r.a.totals.cacheRead, r.a.totals.cacheCreation, r.a.totals.input, r.a.totals.output].every(
        (n) => n > 0
      )
    ).toBe(true);
  });

  it('replayed later, the corpus has moved on: the in-flight requests finished after the window, one more digest failed', async () => {
    const r = await compare('--as-of', EXPECTED.later.asOf);
    const L = EXPECTED.later;
    // the two in-flight requests completed only after window B: labeled late, never added to B's finished calls
    expect(r.b.totals).toMatchObject({
      completed: L.bCompleted,
      attempts: L.bAttempts,
      retries: L.bRetries,
      pendingAttempts: L.bPending,
      lateAttempts: L.bLate,
    });
    expect(r.events.filter((e) => e.type === 'stale_attempt')).toHaveLength(0);
    expect(r.after?.totals).toMatchObject({
      completed: L.afterCompleted,
      failedAttempts: L.afterFailedAttempts,
      failedDigests: L.afterFailedDigests,
    });
  });

  it('keeps roles distinct per native session', async () => {
    const r = await compare('--as-of', '2026-12-25T14:57:00');
    expect([...new Set(r.sessions.map((s) => s.role))].sort()).toEqual(
      [...EXPECTED.roles, 'background'].sort()
    );
    const byRole = new Map<Role, number>();
    for (const s of r.sessions) byRole.set(s.role, (byRole.get(s.role) ?? 0) + s.b.completed);
    // four session owners and two independent reviewer roles carry the after-window
    expect(byRole.get('worker')).toBe(214);
    expect(byRole.get('reviewer')).toBe(91);
    expect(byRole.get('subagent')).toBe(16);
    expect(r.sessions.filter((s) => s.role === 'reviewer')).toHaveLength(2);
    expect(r.sessions.find((s) => s.role === 'subagent')).toMatchObject({
      sessionId: '00000005-0000-4000-8000-00000000000a',
      agent: 'agent-0000000a',
    });
  });

  it('provider quota is a separate source: measured 45% → 100%, hourly 429 calls / 124.817M, the rest unattributed', async () => {
    const r = await compare('--as-of', '2026-12-25T14:57:00');
    const p = r.provider;
    expect(p?.samples.map((s) => s.sampledAt)).toEqual([
      '2026-12-25T05:57:32Z',
      '2026-12-25T06:31:10Z',
      '2026-12-25T06:57:00Z',
    ]);
    expect(p?.samples.map((s) => s.quotaPct)).toEqual([45, 100, 100]);
    // nothing the sample does not state is filled in
    for (const s of p?.samples ?? []) {
      expect(s.plan).toBe('unknown');
      expect(s.tariffVersion).toBe('unknown');
      expect(s.resetAt).toBeNull();
    }
    expect(p?.deltas[0]).toMatchObject({
      deltaPct: 55,
      minutes: EXPECTED.minutesBetweenSamples,
      pctPerMin: 1.64,
      reset: false,
    });
    const rec = p?.recon;
    expect(rec).toMatchObject({
      providerCalls: 429,
      providerTokens: 124_817_000,
      localAttempts: 401,
      unattributedCalls: EXPECTED.provider.unattributed,
    });
    // local attempts = finished calls' 349 + failed 50 + pending 2 — not equal to provider calls, by design
    expect(rec?.localAttempts).not.toBe(rec?.providerCalls);
    expect(r.labels).toEqual(
      expect.arrayContaining([
        expect.stringContaining('not proof of duplicate billing'),
        expect.stringContaining('no weighted estimate'),
      ])
    );
  });

  it('anchors the two windows on the provider samples when no bounds are given', async () => {
    // both windows end where exactly two time-known samples were taken
    const two = join(root, 'two-samples.json');
    writeFileSync(
      two,
      JSON.stringify([
        { sampledAt: '2026-12-25T05:57:32Z', quota: { percentage: 45 } },
        { sampledAt: '2026-12-25T06:31:10Z', quota: { percentage: 100 } },
      ])
    );
    const out = await exec([
      'compare',
      '--root',
      root,
      '--samples',
      two,
      '--minutes',
      '31',
      '--tz',
      '+08:00',
      '--as-of',
      '2026-12-25T14:57:00',
      '--json',
    ]);
    expect(out.code).toBe(0);
    const c = JSON.parse(out.out) as CompareResult;
    expect(c.a.fromLocal).toBe('2026-12-25 13:26:32');
    expect(c.b.fromLocal).toBe('2026-12-25 14:00:10');
    expect(c.b.totals.completed).toBe(324);
  });

  it('the order of the samples in the file swaps neither the windows nor the deltas', async () => {
    const reversed = join(root, 'two-samples-reversed.json');
    writeFileSync(
      reversed,
      JSON.stringify([
        { sampledAt: '2026-12-25T06:31:10Z', quota: { percentage: 100 } },
        { sampledAt: '2026-12-25T05:57:32Z', quota: { percentage: 45 } },
      ])
    );
    const c = JSON.parse(
      (
        await exec([
          'compare',
          '--root',
          root,
          '--samples',
          reversed,
          '--minutes',
          '31',
          '--tz',
          '+08:00',
          '--as-of',
          '2026-12-25T14:57:00',
          '--json',
        ])
      ).out
    ) as CompareResult;
    // A ends at the earlier sample, B at the later one — whatever the file order
    expect(c.a).toMatchObject({ fromLocal: '2026-12-25 13:26:32', toLocal: '2026-12-25 13:57:32' });
    expect(c.b).toMatchObject({ fromLocal: '2026-12-25 14:00:10', toLocal: '2026-12-25 14:31:10' });
    expect(c.a.totals.completed).toBe(387);
    expect(c.b.totals.completed).toBe(324);
    // and the measured delta runs from the earlier sample to the later one
    expect(c.provider?.samples.map((s) => s.quotaPct)).toEqual([45, 100]);
    expect(c.provider?.deltas[0]).toMatchObject({
      from: '2026-12-25T05:57:32Z',
      to: '2026-12-25T06:31:10Z',
      deltaPct: 55,
    });
  });

  it('is deterministic across runs', async () => {
    const [x, y] = await Promise.all([
      compare('--as-of', '2026-12-25T14:57:00'),
      compare('--as-of', '2026-12-25T14:57:00'),
    ]);
    expect(x).toEqual(y);
  });

  it('CLI: human tables for compare and buckets', async () => {
    const table = await exec([
      'compare',
      '--root',
      root,
      '--samples',
      samplesPath,
      '--a-to',
      '2026-12-25T13:57:32',
      '--b-to',
      '2026-12-25T14:31:10',
      '--minutes',
      '31',
      '--tz',
      '+08:00',
      '--as-of',
      '2026-12-25T14:57:00',
      '--top',
      '3',
    ]);
    expect(table.code).toBe(0);
    for (const re of [
      /^completed distinct calls\s+387\s+324\s+-16\.3%$/m,
      /^attempts \(request time in window\)\s+399\s+351\s/m,
      /^ {2}retries \(repeated request digest\)\s+12\s+25\s/m,
      /^ {2}of calls finished in the window\s+399\s+349\s/m,
      /^ {2}of calls finished after the window\s+0\s+0\s/m,
      /^ {2}pending: attempts \/ logical requests\s+0\/0\s+2\/2\s/m,
      /^cache read\s+96\.236M\s+106\.613M\s/m,
      /^input incl\. cache\s+101\.870M\s+111\.850M\s+\+9\.8%$/m,
      /^uncached input \+ output\s+2\.321M\s+1\.135M\s+-51\.1%$/m,
      /failed 50 attempts \/ 7 logical requests/,
      /429 calls \/ 124\.817M tokens/,
      /\(worker\)/,
      /\(reviewer\)/,
      /\(subagent\)/,
      /not proof of duplicate billing/,
    ]) {
      expect(table.out).toMatch(re);
    }
    const b = await exec([
      'buckets',
      '--root',
      root,
      '--from',
      '2026-12-25T14:00:10',
      '--to',
      '2026-12-25T14:31:10',
      '--tz',
      '+08:00',
      '--as-of',
      '2026-12-25T14:57:00',
      '--top',
      '3',
    ]);
    expect(b.code).toBe(0);
    expect(b.out).toContain('TOTAL');
    expect(b.out).toContain('324');
    expect(b.out).toContain('111.850M');
    // the ten-minute buckets of the after-window sum back to the window total
    const bj = JSON.parse(
      (
        await exec([
          'buckets',
          '--root',
          root,
          '--from',
          '2026-12-25T14:00:10',
          '--to',
          '2026-12-25T14:31:10',
          '--tz',
          '+08:00',
          '--as-of',
          '2026-12-25T14:57:00',
          '--json',
        ])
      ).out
    ) as Report;
    expect(bj.buckets.map((x) => x.local)).toEqual([
      '2026-12-25 14:00',
      '2026-12-25 14:10',
      '2026-12-25 14:20',
      '2026-12-25 14:30',
    ]);
    expect(bj.buckets.map((x) => x.partial)).toEqual([true, false, false, true]);
    expect(bj.buckets.reduce((s, x) => s + x.completed, 0)).toBe(324);
    expect(bj.buckets.reduce((s, x) => s + x.inputSide, 0)).toBe(111_850_000);
    expect(bj.sessions.reduce((s, x) => s + x.totals.completed, 0)).toBe(324);
  });
});

// =============================================================================
// provider samples
// =============================================================================

describe('provider samples', () => {
  const raw = (pct: number) => ({ limits: [{ type: 'TOKENS_LIMIT', percentage: pct }] });

  it('reads raw payloads and normalized samples; unknowns stay unknown', () => {
    const { samples, errors } = parseSamplesText(
      JSON.stringify([
        { sampledAt: '2026-12-25T05:57:32Z', source: 'ZAI', ...raw(45) },
        {
          sampledAt: '2026-12-25T06:31:10Z',
          quota: {
            percentage: 100,
            resetAt: '2026-12-25T11:00:00Z',
            plan: 'legacy-v2',
            tariffVersion: 'v3',
          },
        },
        { sampledAt: '2026-12-25T06:40:00Z' },
      ])
    );
    expect(errors).toEqual([]);
    expect(samples[0]).toMatchObject({
      quotaPct: 45,
      resetAt: null,
      plan: 'unknown',
      tariffVersion: 'unknown',
      usage: null,
      error: null,
    });
    expect(samples[1]).toMatchObject({
      quotaPct: 100,
      resetAt: '2026-12-25T11:00:00Z',
      plan: 'legacy-v2',
      tariffVersion: 'v3',
    });
    expect(samples[2]).toMatchObject({ quotaPct: null, plan: 'unknown', tariffVersion: 'unknown' });
  });

  it('reads the read-only monitor stdout: one sample per capture, time supplied by the caller', () => {
    const stdout = [
      'Platform: ZAI',
      '',
      'Model usage data:',
      '',
      '{"code":200,"data":{"modelUsage":[{"modelName":"glm-5.4","usageDetails":[{"time":"2026-12-25 14:00:00","calls":429,"inputTokens":118000000,"outputTokens":6817000}]}]}}',
      '',
      'Tool usage data:',
      '',
      '{"code":200,"data":{"toolUsage":[]}}',
      '',
      'Quota limit data:',
      '',
      '{"limits":[{"type":"Token usage(5 Hour)","percentage":100},{"type":"MCP usage(1 Month)","percentage":3,"usageDetails":{}}]}',
      '',
    ].join('\n');
    const { samples } = parseSamplesText(stdout, '2026-12-25T06:31:10Z');
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      sampledAt: '2026-12-25T06:31:10Z',
      source: 'ZAI',
      quotaPct: 100,
      plan: 'unknown',
      tariffVersion: 'unknown',
      usage: {
        calls: 429,
        inputTokens: 118_000_000,
        outputTokens: 6_817_000,
        totalTokens: null,
        window: { start: null, end: null },
      },
    });
    // without a capture time the sample is time-unknown — no delta can be measured from it
    const [untimed] = parseSamplesText(stdout).samples;
    expect(untimed.sampledAt).toBeNull();
    expect(
      sampleDeltas([
        { ...untimed, quotaPct: 45 },
        { ...untimed, quotaPct: 100 },
      ])[0]
    ).toMatchObject({ minutes: null, deltaPct: null, pctPerMin: null });
  });

  it('an unavailable API is data, not a crash', () => {
    const noToken = parseSamplesText(
      'Error: ANTHROPIC_AUTH_TOKEN is not set\n',
      '2026-12-25T06:31:10Z'
    );
    expect(noToken.samples[0]).toMatchObject({
      error: 'Error: ANTHROPIC_AUTH_TOKEN is not set',
      quotaPct: null,
      usage: null,
    });
    const down = parseSamplesText(
      'Request failed: [Quota limit] HTTP 503\n{"error":"upstream unavailable"}',
      null
    );
    expect(down.samples[0].error).toContain('HTTP 503');
    const garbage = parseSamplesText('this is not a sample', null);
    expect(garbage.samples).toEqual([]);
    expect(garbage.errors[0]).toContain('neither JSON');
    const empty = parseSamplesText('   ', null);
    expect(empty.errors).toEqual(['empty sample file']);
  });

  it('measures deltas between samples; a dropped percentage is a window reset, not negative usage', () => {
    const s = (t: string, pct: number) =>
      parseSamplesText(JSON.stringify({ sampledAt: t, ...raw(pct) })).samples[0];
    const d = sampleDeltas([
      s('2026-12-25T05:57:32Z', 45),
      s('2026-12-25T06:31:10Z', 100),
      s('2026-12-25T11:05:00Z', 3),
      s('2026-12-25T11:35:00Z', 9.5),
    ]);
    expect(d[0]).toEqual({
      from: '2026-12-25T05:57:32Z',
      to: '2026-12-25T06:31:10Z',
      minutes: 33.63,
      deltaPct: 55,
      pctPerMin: 1.64,
      reset: false,
    });
    // manual reset / new 5-hour window: measured drop, delta withheld
    expect(d[1]).toMatchObject({ reset: true, deltaPct: null, pctPerMin: null });
    expect(d[2]).toMatchObject({ reset: false, deltaPct: 6.5, pctPerMin: 0.22 });
  });

  it('model usage: the deepest level carrying token counters wins; an unknown shape is unknown', () => {
    const perModelWithHours = [
      {
        modelName: 'a',
        inputTokens: 5,
        outputTokens: 1,
        usageDetails: [
          { calls: 2, inputTokens: 3, outputTokens: 1 },
          { calls: 3, inputTokens: 2 },
        ],
      },
    ];
    expect(usageTotals({ modelUsage: perModelWithHours })).toEqual({
      calls: 5,
      inputTokens: 5,
      outputTokens: null,
      totalTokens: null,
    });
    expect(
      usageTotals([
        { calls: 1, total_tokens: 7 },
        { calls: 1, total_tokens: 8 },
      ])
    ).toEqual({ calls: 2, inputTokens: null, outputTokens: null, totalTokens: 15 });
    expect(usageTotals({ somethingElse: [{ foo: 1 }] })).toBeNull();
    const s = parseSamplesText(
      JSON.stringify({
        sampledAt: '2026-12-25T06:57:00Z',
        ...raw(100),
        usageReport: { rows: [{ x: 1 }] },
      })
    ).samples[0];
    expect(s.usage).toBeNull();
  });

  it('reconciles provider calls against local attempts over the provider\u2019s own window only', () => {
    const base = parseSamplesText(
      JSON.stringify({
        sampledAt: '2026-12-25T06:57:00Z',
        ...raw(100),
        startTime: '2026-12-25T06:00:00Z',
        endTime: '2026-12-25T07:00:00Z',
        modelUsage: [
          { usageDetails: [{ calls: 429, inputTokens: 118_000_000, outputTokens: 6_817_000 }] },
        ],
      })
    ).samples[0];
    const rec = reconcile(base, {
      attempts: 401,
      failedAttempts: 50,
      pendingAttempts: 2,
      completed: 324,
    });
    expect(rec).toMatchObject({
      window: { start: '2026-12-25T06:00:00Z', end: '2026-12-25T07:00:00Z' },
      providerCalls: 429,
      providerTokens: 124_817_000,
      localAttempts: 401,
      localLinkedAttempts: 349,
      localCompleted: 324,
      localFailedAttempts: 50,
      localPendingAttempts: 2,
      unattributedCalls: 28,
    });
    // no stated window, a failed sample, or no local data → nothing to align with
    expect(
      reconcile(
        { ...base, usage: { ...base.usage!, window: { start: null, end: null } } },
        { attempts: 1, failedAttempts: 0, pendingAttempts: 0, completed: 1 }
      )
    ).toBeNull();
    expect(
      reconcile(
        { ...base, error: 'HTTP 503' },
        { attempts: 1, failedAttempts: 0, pendingAttempts: 0, completed: 1 }
      )
    ).toBeNull();
    expect(reconcile(base, null)).toBeNull();
    expect(
      reconcile(
        { ...base, usage: null },
        { attempts: 1, failedAttempts: 0, pendingAttempts: 0, completed: 1 }
      )
    ).toBeNull();
  });

  it('withholds usage across an observed reset even when the percentage rises', async () => {
    const root = tmpRoot();
    write(root, 'reset.jsonl', [
      { sampledAt: at(-1200), quota: { percentage: 8, resetAt: T0 / 1000 } },
      { sampledAt: at(-600), quota: { percentage: 10, resetAt: T0 } },
      { sampledAt: '2026-12-25T14:00:00+08:00', quota: { percentage: 30, resetAt: T0 } },
      { sampledAt: at(600), quota: { percentage: 35, resetAt: 1e30 } },
    ]);
    const args = ['provider', '--samples', join(root, 'reset.jsonl')];
    const now = T0 + 10 * 60_000;
    const json = await exec([...args, '--json'], now);
    expect(json.code).toBe(0);
    const { samples, deltas, events } = JSON.parse(json.out);
    expect(samples[0].resetAt).toBe(at(0));
    expect(samples[1].resetAt).toBe(samples[0].resetAt);
    expect(samples[3].resetAt).toBeNull();
    expect(deltas[0]).toMatchObject({ reset: false, deltaPct: 2 });
    expect(deltas[1]).toMatchObject({ reset: true, deltaPct: null, pctPerMin: null });
    expect(deltas[2]).toMatchObject({ reset: false, deltaPct: 5 });
    expect(events).toEqual([expect.stringContaining('sample_reset')]);
    const table = await exec(args, now);
    expect(table.out).toContain('sample_reset');
    expect(table.out).not.toContain('percentage dropped');
  });

  it('provider command: table, unknowns, stale and reset events', async () => {
    const root = tmpRoot();
    const file = join(root, 'samples.json');
    writeFileSync(
      file,
      [
        JSON.stringify({ sampledAt: '2026-12-25T05:57:32Z', ...raw(45) }),
        JSON.stringify({ sampledAt: '2026-12-25T06:31:10Z', ...raw(100) }),
        JSON.stringify({ sampledAt: '2026-12-25T11:05:00Z', ...raw(3) }),
      ].join('\n')
    );
    const r = await exec(['provider', '--samples', file], Date.parse('2026-12-25T11:06:00Z'));
    expect(r.code).toBe(0);
    for (const line of ['45%', '100%', 'RESET', 'unknown']) expect(r.out).toContain(line);
    expect(r.out).not.toContain('sample_stale');
    const stale = await exec(
      ['provider', '--samples', file, '--json'],
      Date.parse('2026-12-25T13:00:00Z')
    );
    expect(JSON.parse(stale.out).events.join('\n')).toContain('sample_stale');
    const missing = await exec(['provider']);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('--samples');
  });
});
