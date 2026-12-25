/**
 * quota-monitor CLI — 10-minute per-session quota monitoring and provider
 * reconciliation over ~/.claude/projects (issue #156). CLI-only slice: no GUI,
 * no network, no launching or stopping of sessions — it reads local transcripts
 * and the provider samples the existing read-only usage monitor captured.
 *
 * Carriers (observed in Claude Code 2.1.3xx transcripts; a transcript without
 * them is reported as a gap, never guessed):
 *   api-request  {id, requestDigest, params.model}  ONE REQUEST ATTEMPT. A
 *                logical request = distinct requestDigest, so a repeated
 *                digest is a retry ("digest duplicate").
 *   assistant    real model + usage                 the completed call, deduped
 *                by the canon ledger (scripts/turn-accounting.mjs);
 *                requestRef === api-request.id links it to its attempt.
 *   assistant    <synthetic> / isApiErrorMessage    terminal request error
 *                ("API Error: 429 …") once retries are exhausted.
 *   system/api_error                               a failed attempt that was retried.
 *   api-request-route {provider, credential}       provider/account identity.
 *
 * Attribution rules:
 *   - a completed call belongs to the bucket of its FINAL line (the usage is
 *     final there); every attempt belongs to the bucket of its own request
 *     time — what the provider counts as calls;
 *   - attempts of a request with no completed output are FAILED when a terminal
 *     error follows them, otherwise PENDING (in flight, lost, or cut off);
 *   - lines at or after --as-of are ignored — the corpus replayed as it was then.
 *
 * Usage:
 *   quota-monitor buckets  --from T --to T | --to T --minutes N   10-minute table
 *   quota-monitor compare  --a-to T --b-to T --minutes N           two equal windows
 *   quota-monitor provider --samples FILE                         quota samples
 * Flags:
 *   --root <dir>          transcripts root (default ~/.claude/projects)
 *   --project <dir>       one project directory instead of all
 *   --as-of <time>        replay the corpus as it was at this instant
 *   --bucket-minutes N    bucket size for `buckets` (default 10)
 *   --tz <IANA|+HH:MM>    bucket zone and zone-local time input (default: system)
 *   --samples FILE        provider samples: JSON array / JSONL / monitor stdout
 *   --model <prefix>      only calls of models starting with this prefix
 *   --stale-minutes N     pending-attempt age that raises a stale event (default 10)
 *   --rate-mult N         input-side rate multiple of the median of the window's
 *                         other buckets that raises an abnormal-rate event (default 5)
 *   --fail-attempts N     failed attempts per digest that raise an event (default 3)
 *   --top N               session rows in the table (default 20)
 *   --json                machine-readable output
 */

import { getProjectsBasePath } from '@main/utils/pathDecoder';
import {
  billedRequestKey,
  createRequestLedger,
  inputSideTokens,
  isRealUserLine,
} from '@shared/turnAccounting';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';

import { pad, padL, resolveProjectDir, short } from './analyzeSession';
import { isDirectRun, takeFlagValue, wantsHelp } from './args';
import {
  parseSamplesText,
  PROVIDER_LABELS,
  type ProviderSample,
  type Recon,
  reconcile,
  sampleDeltas,
  sampleEvents,
} from './quotaProvider';
import { mapWithConcurrency } from './sessionInventory';
import { listSessionFiles, percentiles } from './toolStats';

// =============================================================================
// Types
// =============================================================================

type Billable = Parameters<ReturnType<typeof createRequestLedger>['bill']>[0];
type Usage = NonNullable<NonNullable<Billable['message']>['usage']>;

export type Role = 'session' | 'worker' | 'reviewer' | 'orchestrator' | 'background' | 'subagent';

/** Fixed offset ("+08:00") or an IANA zone name ("Asia/Shanghai"). */
export type Tz = { fixedMs: number; label: string } | { name: string };

interface RawLine {
  type?: string;
  subtype?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  entrypoint?: string;
  requestId?: string;
  requestRef?: string;
  id?: string;
  requestDigest?: string;
  provider?: string;
  credential?: string;
  isApiErrorMessage?: boolean;
  apiErrorStatus?: number | string;
  params?: { model?: string };
  error?: { status?: number; message?: string };
  message?: { id?: string; model?: string; usage?: Usage; content?: unknown };
}

interface CompEv {
  ts: number;
  m: Billable;
  ref?: string;
  usage: Usage;
}
interface AttemptEv {
  ts: number;
  id: string;
  digest: string;
  model?: string;
}
interface ErrEv {
  ts: number;
  kind: 'terminal' | 'retry';
  key: string;
}

/** Counters of one bucket (or of a whole window when summed). */
interface Acc {
  completed: number;
  linked: number;
  /** in-window attempts behind calls that finished in the window */
  linkedAttempts: number;
  /** in-window attempts of calls that finished only after the window */
  lateAttempts: number;
  failedAttempts: number;
  failedDigests: number;
  pendingAttempts: number;
  pendingDigests: number;
  /** logical requests that have an attempt in the bucket */
  digests: number;
  cacheRead: number;
  cacheCreation: number;
  input: number;
  output: number;
  errors: number;
  retryEvents: number;
  errorsByKey: Record<string, number>;
  latency: number[];
}

export interface Stat {
  /** distinct finished calls — the canon ledger's request identity (final line in the window) */
  completed: number;
  /** completed calls linked to an api-request attempt */
  linked: number;
  /** distinct api-request attempts whose request time lies in the window — what the provider counts as calls */
  attempts: number;
  /** distinct logical requests (requestDigest) with an attempt in the window */
  digests: number;
  /** attempts − digests: a repeated requestDigest (a retry or a re-send) */
  retries: number;
  /** attempts of the logical requests that finished in the window */
  linkedAttempts: number;
  /** attempts of requests still unfinished at the window edge that finished later */
  lateAttempts: number;
  /** attempts of logical requests that ended in a terminal request error */
  failedAttempts: number;
  failedDigests: number;
  /** attempts with neither completion nor error as of the cutoff (in flight / lost) */
  pendingAttempts: number;
  pendingDigests: number;
  cacheRead: number;
  cacheCreation: number;
  /** uncached input */
  input: number;
  output: number;
  /** input + cache read + cache creation (the canon inputSideTokens sum) */
  inputSide: number;
  uncachedPlusOutput: number;
  /** terminal request errors ("API Error: …" carriers) */
  errors: number;
  /** system/api_error carriers — attempts that failed and were retried */
  retryEvents: number;
  /** "status:providerCode" → count, terminal + retried */
  errorsByKey: Record<string, number>;
  /** attempt → final line, linked calls only */
  latency: { p50: number; p95: number; max: number } | null;
}

export interface BucketStat extends Stat {
  /** bucket start, UTC */
  start: string;
  /** bucket start in --tz */
  local: string;
  /** cut by a window edge — its rate uses the overlapped minutes only */
  partial: boolean;
}

export interface FailedDigest {
  digest: string;
  /** attempts observed up to the cutoff */
  attempts: number;
  /** attempts inside the window */
  windowAttempts: number;
  firstTs: number;
  lastTs: number;
  /** "status:providerCode" of the last error carrier, null when none was linked */
  key: string | null;
  failed: boolean;
}

interface RowOut {
  project: string;
  sessionId: string;
  agent?: string;
  role: Role;
  roleSource: string;
  models: string[];
  provider: { provider: string; credential: string } | null;
  acc: Map<number, Acc>;
  failed: FailedDigest[];
  pending: FailedDigest[];
  gaps: {
    unlinkedCalls: number;
    dupAttemptLines: number;
    unlinkedErrors: number;
    disorder: number;
  };
}

export interface SessionRow {
  project: string;
  sessionId: string;
  agent?: string;
  role: Role;
  roleSource: string;
  models: string[];
  provider: { provider: string; credential: string } | null;
  totals: Stat;
  buckets: BucketStat[];
}

export interface QmEvent {
  type: 'abnormal_rate' | 'failed_digest' | 'stale_attempt' | 'carrier_gap' | 'ingestion_disorder';
  subject: string;
  reason: string;
  durationMs: number | null;
  top: { session: string; role: Role; value: number }[];
}

interface WindowInfo {
  from: string;
  to: string;
  fromLocal: string;
  toLocal: string;
  minutes: number;
}

export interface Report {
  window: WindowInfo & {
    tz: string;
    bucketMinutes: number;
    asOf: string | null;
    asOfLocal: string | null;
  };
  files: { listed: number; active: number };
  buckets: BucketStat[];
  sessions: SessionRow[];
  totals: Stat;
  events: QmEvent[];
  gaps: {
    unlinkedCalls: number;
    dupAttemptLines: number;
    unlinkedErrors: number;
    disorderedFiles: number;
  };
}

export interface CompareSessionRow {
  project: string;
  sessionId: string;
  agent?: string;
  role: Role;
  a: Stat;
  b: Stat;
}

export interface CompareResult {
  tz: string;
  asOf: string | null;
  asOfLocal: string | null;
  a: WindowInfo & { totals: Stat };
  b: WindowInfo & { totals: Stat };
  /** [b.to, as-of): what happened after window B up to the cutoff */
  after: (WindowInfo & { totals: Stat }) | null;
  delta: {
    completedPct: number | null;
    inputSidePct: number | null;
    uncachedPlusOutputPct: number | null;
  };
  sessions: CompareSessionRow[];
  provider: {
    samples: ProviderSample[];
    deltas: ReturnType<typeof sampleDeltas>;
    recon: Recon | null;
  } | null;
  events: QmEvent[];
  labels: string[];
}

export interface ScanOpts {
  root: string;
  projectDir?: string;
  fromMs: number;
  toMs: number;
  /** replay the corpus as it was at this instant — lines at/after it are ignored */
  asOfMs: number | null;
  /** api-request lines are read from fromMs − lookback: a call's first attempts precede its completion */
  lookbackMs: number;
  bucketMs: number;
  tz: Tz;
  bucketOf: (ts: number) => number;
  modelPrefix?: string;
}

export interface ReportOpts extends ScanOpts {
  nowMs: number;
  staleMinutes: number;
  rateMult: number;
  failAttempts: number;
}

export interface CompareOpts extends Omit<ReportOpts, 'fromMs' | 'toMs' | 'bucketOf'> {
  aFromMs: number;
  aToMs: number;
  bFromMs: number;
  bToMs: number;
  samplesText: string | null;
  /** capture time of a samples file that records none — its mtime */
  samplesMtime: string | null;
}

const MAX_EVENTS = 50;
/** api-request lines older than this before the window are not read */
export const LOOKBACK_MS = 60 * 60_000;
const API_ERROR = 'API Error';

// =============================================================================
// Time zone
// =============================================================================

export function parseTz(s: string | null | undefined): Tz | null {
  if (!s) return { name: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(s.trim());
  if (m) {
    const mins = Number(m[2]) * 60 + Number(m[3]);
    return { fixedMs: (m[1] === '-' ? -1 : 1) * mins * 60_000, label: `${m[1]}${m[2]}:${m[3]}` };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: s });
    return { name: s };
  } catch {
    return null;
  }
}

const offsetCache = new Map<string, number>();
const hourKey = (ms: number): number => Math.floor(ms / 3_600_000);

/** UTC offset of `tz` at `instant` (ms), cached per zone-hour. */
export function tzOffsetMs(tz: Tz, instant: number): number {
  if ('fixedMs' in tz) return tz.fixedMs;
  const key = `${tz.name}|${hourKey(instant)}`;
  const hit = offsetCache.get(key);
  if (hit !== undefined) return hit;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz.name,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second')
  );
  const off = asUtc - Math.floor(instant / 1000) * 1000;
  // ponytail: one entry per zone-hour a process touches — fine for a CLI run,
  // evict if this ever moves into the long-lived app
  offsetCache.set(key, off);
  return off;
}

export const tzLabel = (tz: Tz): string => ('fixedMs' in tz ? tz.label : tz.name);

/** "YYYY-MM-DD HH:mm" (or with seconds) in `tz`. */
export function formatLocal(tz: Tz, ms: number, withSeconds = false): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'fixedMs' in tz ? 'UTC' : tz.name,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  }).formatToParts(new Date('fixedMs' in tz ? ms + tz.fixedMs : ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  const hm = `${get('hour')}:${get('minute')}`;
  const time = withSeconds ? `${hm}:${get('second')}` : hm;
  return `${get('year')}-${get('month')}-${get('day')} ${time}`;
}

/** Bucket start (UTC ms) of an instant: buckets align on the zone's wall clock.
 * One offset per instant — the start is a wall-clock mark of that same offset,
 * not an instant to re-evaluate (that would misfile the first hours after a
 * DST transition). */
export function makeBucketer(tz: Tz, bucketMs: number): (ts: number) => number {
  return (ts: number): number => {
    const off = tzOffsetMs(tz, ts);
    return Math.floor((ts + off) / bucketMs) * bucketMs - off;
  };
}

/**
 * ISO-8601 (Z or offset), a date, or a zone-local "YYYY-MM-DD[ T]HH:mm[:ss]"
 * interpreted in `tz`. null when malformed.
 */
export function parseTime(s: string, tz: Tz): number | null {
  const t = s.trim();
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d\d))?$/.exec(t);
  if (local) {
    const asUtc = Date.parse(`${local[1]}T${local[2]}:${local[3]}:${local[4] ?? '00'}Z`);
    if (Number.isNaN(asUtc)) return null;
    // the offset of that wall-clock time, read at the instant itself — not at
    // the same digits read as UTC, which sit hours away around a DST transition
    const guess = asUtc - tzOffsetMs(tz, asUtc);
    return asUtc - tzOffsetMs(tz, guess);
  }
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : ms;
}

// =============================================================================
// Identity
// =============================================================================

const REVIEWER_TITLE_RE = /\bAO review task\b/i;
// JS \b is ASCII-only — a Cyrillic head ends with a lookahead instead of a word boundary
const REVIEW_HEAD_RE = /^\s*(ревью|review)(?![a-zа-яё])/i;
const POLITE_REVIEW_RE =
  /^\s*(сделай|сделать|выполни|do|perform|please)\s+(ревью|review)(?![a-zа-яё])/i;
const WORKER_HEAD_RE = /^\s*(?:задача|реализуй|исправь|implement|fix|task)(?![a-zа-яё])/i;
const ISSUE_RE = /\bissue\s*#?\d+/i;

/** Role only from what the transcript states: its path, a line's entrypoint,
 * or the head of the first real user prompt. The prompt itself is never kept. */
export function classifyRole(
  rel: string[],
  promptHead: string | null,
  entrypoint: string | null
): { role: Role; roleSource: string } {
  if (rel.includes('subagents')) return { role: 'subagent', roleSource: 'path' };
  if ((rel[0] ?? '').endsWith('-orchestrator')) return { role: 'orchestrator', roleSource: 'path' };
  if (entrypoint === 'agent-orchestrator') return { role: 'background', roleSource: 'entrypoint' };
  if (
    promptHead &&
    (promptHead.includes('/reviewer/requests/') ||
      REVIEWER_TITLE_RE.test(promptHead) ||
      REVIEW_HEAD_RE.test(promptHead) ||
      POLITE_REVIEW_RE.test(promptHead))
  )
    return { role: 'reviewer', roleSource: 'prompt' };
  if (promptHead && (WORKER_HEAD_RE.test(promptHead) || ISSUE_RE.test(promptHead)))
    return { role: 'worker', roleSource: 'prompt' };
  return { role: 'session', roleSource: 'default' };
}

/** Provider/account labels are exported only as short identifiers — anything
 * token-like is redacted before it can reach an output. */
const redact = (v: unknown): string =>
  typeof v === 'string' && /^[\w.-]{1,24}$/.test(v) ? v : '<redacted>';

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const block = b as { type?: unknown; text?: unknown } | null;
      return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
    })
    .join('\n');
}

/** "status:providerCode" out of a request-error carrier — digits only, never the message. */
export function errorKey(text: string, status: number | string | undefined): string {
  const s =
    typeof status === 'number'
      ? String(status)
      : typeof status === 'string' && /^\d{3}$/.test(status)
        ? status
        : (new RegExp(`^${API_ERROR}:\\s*(\\d{3})\\b`).exec(text)?.[1] ??
          /^(\d{3})\b/.exec(text.trim())?.[1] ??
          'n/a');
  const code = /"code"\s*:\s*"?(\d{3,6})"?/.exec(text)?.[1] ?? /\[(\d{4})\]\[/.exec(text)?.[1];
  return code ? `${s}:${code}` : s;
}

// =============================================================================
// Per-file scan
// =============================================================================

interface FileEvents {
  comps: CompEv[];
  attempts: AttemptEv[];
  errs: ErrEv[];
  models: Set<string>;
  provider: RowOut['provider'];
  promptHead: string | null;
  entrypoint: string | null;
  disorder: number;
}

const usageOf = (u: Usage | null | undefined): Usage => ({
  input_tokens: u?.input_tokens ?? 0,
  cache_read_input_tokens: u?.cache_read_input_tokens ?? 0,
  cache_creation_input_tokens: u?.cache_creation_input_tokens ?? 0,
  output_tokens: u?.output_tokens ?? 0,
});

/** Streaming pass: pulls the carrier lines of one transcript into compact events.
 * Carrier lines are kept up to --as-of (or EOF) — whether a request that
 * started inside the window later completed or failed is only known afterwards. */
async function readEvents(
  file: string,
  o: ScanOpts,
  skipSidechain: boolean
): Promise<FileEvents | null> {
  const ev: FileEvents = {
    comps: [],
    attempts: [],
    errs: [],
    models: new Set<string>(),
    provider: null,
    promptHead: null,
    entrypoint: null,
    disorder: 0,
  };
  let prevTs = Number.NaN;
  const rl = readline.createInterface({
    input: fs.createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of rl) {
      if (!line.startsWith('{')) continue;
      let m: RawLine;
      try {
        m = JSON.parse(line) as RawLine;
      } catch {
        continue;
      }
      const ts = Date.parse(m.timestamp ?? '');
      if (!Number.isFinite(ts)) continue;
      if (o.asOfMs !== null && ts >= o.asOfMs) continue;
      if (m.type === 'api-request-route') {
        ev.provider = { provider: redact(m.provider), credential: redact(m.credential) };
        continue;
      }
      if (ev.entrypoint === null && typeof m.entrypoint === 'string') ev.entrypoint = m.entrypoint;
      if (ev.promptHead === null && isRealUserLine(m as Billable)) {
        const head = textOf(m.message?.content).slice(0, 240);
        if (head.trim() !== '' && !head.trimStart().startsWith('<')) ev.promptHead = head;
      }
      const model = m.message?.model ?? m.params?.model;
      const offModel =
        o.modelPrefix !== undefined && model !== undefined && !model.startsWith(o.modelPrefix);
      // a session with separate subagent transcripts skips every carrier copy
      // embedded in its own file: completions AND the error lines the parent mirrors
      const mirrored = m.isSidechain === true && skipSidechain;
      let carrier = true;
      if (m.type === 'api-request') {
        if (
          !mirrored &&
          ts >= o.fromMs - o.lookbackMs &&
          !offModel &&
          typeof m.id === 'string' &&
          typeof m.requestDigest === 'string'
        )
          ev.attempts.push({ ts, id: m.id, digest: m.requestDigest, model: m.params?.model });
      } else if (m.type === 'assistant' && m.message?.usage && m.message.model === '<synthetic>') {
        const text = textOf(m.message.content);
        // "No response requested." and other synthetic lines are not request errors
        if (!mirrored && text.startsWith(API_ERROR) && ts >= o.fromMs)
          ev.errs.push({ ts, kind: 'terminal', key: errorKey(text, m.apiErrorStatus) });
      } else if (
        m.type === 'assistant' &&
        m.message?.usage &&
        typeof m.message.model === 'string'
      ) {
        if (ts >= o.fromMs && !offModel && !mirrored) {
          ev.models.add(m.message.model);
          ev.comps.push({
            ts,
            m: m as Billable,
            ref: m.requestRef,
            usage: usageOf(m.message.usage),
          });
        }
      } else if (m.type === 'system' && m.subtype === 'api_error') {
        if (!mirrored && ts >= o.fromMs)
          ev.errs.push({
            ts,
            kind: 'retry',
            key: errorKey(String(m.error?.message ?? ''), m.error?.status),
          });
      } else {
        carrier = false;
      }
      // the transcript is append-only, but not strictly time-ordered
      if (carrier && !mirrored) {
        if (Number.isFinite(prevTs) && ts < prevTs) ev.disorder += 1;
        prevTs = ts;
      }
    }
  } catch {
    return null; // vanished or unreadable mid-scan
  }
  return ev;
}

interface Req {
  lastTs: number;
  usage: Usage;
  ref?: string;
}

const newAcc = (): Acc => ({
  completed: 0,
  linked: 0,
  linkedAttempts: 0,
  lateAttempts: 0,
  failedAttempts: 0,
  failedDigests: 0,
  pendingAttempts: 0,
  pendingDigests: 0,
  digests: 0,
  cacheRead: 0,
  cacheCreation: 0,
  input: 0,
  output: 0,
  errors: 0,
  retryEvents: 0,
  errorsByKey: {},
  latency: [],
});

/** Second pass: canon-ledger identity, buckets, attempt linkage, failed/pending requests. */
function analyzeEvents(
  ev: FileEvents,
  meta: { rel: string[]; base: string; isSub: boolean },
  o: ScanOpts
): RowOut | null {
  if (ev.comps.length === 0 && ev.attempts.length === 0 && ev.errs.length === 0) return null;
  const acc = new Map<number, Acc>();
  const accAt = (ts: number): Acc => {
    const b = o.bucketOf(ts);
    let a = acc.get(b);
    if (!a) {
      a = newAcc();
      acc.set(b, a);
    }
    return a;
  };
  const inWindow = (ts: number): boolean => ts >= o.fromMs && ts < o.toMs;

  // --- completed calls: the canon ledger is the identity oracle. bill() with
  // replace=false never touches a request's counters; `keys` grows exactly when
  // a line opens a new request, mixed requestId / bare message.id shapes included.
  const comps = [...ev.comps].sort((a, b) => a.ts - b.ts);
  const seen = createRequestLedger();
  const byKey = new Map<string, Req>();
  const reqs: Req[] = [];
  for (const c of comps) {
    const before = seen.keys;
    seen.bill(c.m, 0, false);
    const mid = c.m.message?.id ?? c.m.messageId;
    let r: Req | undefined;
    if (seen.keys !== before + 1)
      r =
        byKey.get(String(c.m.requestId ?? '')) ?? (mid !== undefined ? byKey.get(mid) : undefined);
    if (!r) {
      r = { lastTs: c.ts, usage: c.usage, ref: c.ref };
      reqs.push(r);
      byKey.set(String(billedRequestKey(c.m) ?? `#anon-${reqs.length}`), r);
      // canon alias: bare message.id lines belong to the request of a head line that carries requestId
      if (c.m.requestId !== undefined && mid !== undefined) byKey.set(mid, r);
    }
    // the newest line carries the final counters — keep-last, as the ledger's forward scan
    r.lastTs = c.ts;
    r.usage = c.usage;
    if (c.ref !== undefined) r.ref = c.ref;
  }

  // --- attempts: one per api-request id (a re-logged line is not a new attempt)
  const attempts = [...ev.attempts].sort((a, b) => a.ts - b.ts);
  const attById = new Map<string, AttemptEv>();
  const byDigest = new Map<string, AttemptEv[]>();
  for (const a of attempts) {
    if (attById.has(a.id)) continue;
    attById.set(a.id, a);
    const list = byDigest.get(a.digest);
    if (list) list.push(a);
    else byDigest.set(a.digest, [a]);
  }
  const dupAttemptLines = attempts.length - attById.size;

  const doneLastTs = new Map<string, number>();
  const successful = new Set<string>();
  let unlinkedCalls = 0;
  for (const r of reqs) {
    const a = r.ref !== undefined ? attById.get(r.ref) : undefined;
    if (a) {
      successful.add(a.id);
      if (!doneLastTs.has(a.digest)) doneLastTs.set(a.digest, r.lastTs);
    }
    if (!inWindow(r.lastTs)) continue; // finishes after the window — not this window's call
    const b = accAt(r.lastTs);
    b.completed += 1;
    b.input += r.usage.input_tokens ?? 0;
    b.cacheRead += r.usage.cache_read_input_tokens ?? 0;
    b.cacheCreation += r.usage.cache_creation_input_tokens ?? 0;
    b.output += r.usage.output_tokens ?? 0;
    if (a) {
      b.linked += 1;
      b.latency.push(Math.max(0, r.lastTs - a.ts));
    } else {
      unlinkedCalls += 1;
    }
  }

  // --- request errors → the attempt they explain (the latest unfinished one before them)
  const ordered = [...attById.values()];
  // an attempt can carry one retry event AND be the one a terminal error closes
  const explained: Record<ErrEv['kind'], Set<string>> = {
    terminal: new Set<string>(),
    retry: new Set<string>(),
  };
  const errByDigest = new Map<string, { key: string | null; terminal: number }>();
  let unlinkedErrors = 0;
  for (const e of [...ev.errs].sort((x, y) => x.ts - y.ts)) {
    let linked = false;
    for (let j = ordered.length - 1; j >= 0; j -= 1) {
      const a = ordered[j];
      if (a.ts > e.ts) continue;
      // a request that had already completed when the error was written is not
      // explained by it — but one that completed only later (a failed attempt,
      // then a successful retry of the same digest) still is
      const done = doneLastTs.get(a.digest);
      if (
        successful.has(a.id) ||
        (done !== undefined && done <= e.ts) ||
        explained[e.kind].has(a.id)
      )
        continue;
      explained[e.kind].add(a.id);
      const g = errByDigest.get(a.digest);
      errByDigest.set(a.digest, {
        key: e.key,
        terminal: (g?.terminal ?? 0) + (e.kind === 'terminal' ? 1 : 0),
      });
      linked = true;
      break;
    }
    if (!linked) unlinkedErrors += 1;
    if (inWindow(e.ts)) {
      const b = accAt(e.ts);
      if (e.kind === 'terminal') b.errors += 1;
      else b.retryEvents += 1;
      b.errorsByKey[e.key] = (b.errorsByKey[e.key] ?? 0) + 1;
    }
  }

  // --- attempts by request time: every attempt lands in its own bucket and a
  // logical request opens in the bucket of its first in-window attempt
  const failed: FailedDigest[] = [];
  const pending: FailedDigest[] = [];
  for (const [digest, list] of byDigest) {
    const win = list.filter((a) => inWindow(a.ts));
    if (win.length === 0) continue;
    const done = doneLastTs.get(digest);
    const g = errByDigest.get(digest);
    const isFailed = done === undefined && (g?.terminal ?? 0) > 0;
    const isLinked = done !== undefined && inWindow(done);
    accAt(win[0].ts).digests += 1;
    for (const a of win) {
      const b = accAt(a.ts);
      if (isLinked) b.linkedAttempts += 1;
      else if (done !== undefined) b.lateAttempts += 1;
      else if (isFailed) b.failedAttempts += 1;
      else b.pendingAttempts += 1;
    }
    if (done !== undefined) continue;
    (isFailed ? failed : pending).push({
      digest,
      attempts: list.length,
      windowAttempts: win.length,
      firstTs: list[0].ts,
      lastTs: list[list.length - 1].ts,
      key: g?.key ?? null,
      failed: isFailed,
    });
    for (const a of win) if (a.model !== undefined) ev.models.add(a.model);
    if (isFailed) accAt(win[0].ts).failedDigests += 1;
    else accAt(win[0].ts).pendingDigests += 1;
  }

  const subIdx = meta.rel.lastIndexOf('subagents');
  const role = classifyRole(meta.rel, ev.promptHead, ev.entrypoint);
  return {
    project: meta.rel[0] ?? '',
    sessionId: meta.isSub ? (meta.rel[subIdx - 1] ?? meta.base) : meta.base,
    agent: meta.isSub ? meta.base : undefined,
    role: role.role,
    roleSource: role.roleSource,
    models: [...ev.models].sort((a, b) => a.localeCompare(b)),
    provider: ev.provider,
    acc,
    failed,
    pending,
    gaps: { unlinkedCalls, dupAttemptLines, unlinkedErrors, disorder: ev.disorder },
  };
}

async function scanFile(
  file: string,
  o: ScanOpts,
  sessionsWithSubagents: Set<string>
): Promise<RowOut | null> {
  const rel = path.relative(o.root, file).split(path.sep);
  const base = path.basename(file, '.jsonl');
  const isSub = rel.includes('subagents');
  // ponytail: a session with separate subagent transcripts skips the copies
  // embedded in its own file (the parent mirrors sidechains incompletely);
  // sessions that predate the nested layout keep their embedded sidechain
  // lines in the session's own row
  const skipSidechain = !isSub && sessionsWithSubagents.has(base);
  const ev = await readEvents(file, o, skipSidechain);
  return ev ? analyzeEvents(ev, { rel, base, isSub }, o) : null;
}

// =============================================================================
// Corpus walk
// =============================================================================

async function scanWindow(o: ScanOpts): Promise<{ rows: RowOut[]; listed: number }> {
  let dirs: string[];
  if (o.projectDir) {
    dirs = [o.projectDir];
  } else {
    const es = await fs.promises.readdir(o.root, { withFileTypes: true });
    dirs = es.filter((e) => e.isDirectory()).map((e) => path.join(o.root, e.name));
  }
  // mapWithConcurrency returns in completion order — every job carries its own context
  const groups = await mapWithConcurrency(dirs, 8, async (dir) => ({
    dir,
    files: await listSessionFiles(dir),
  }));
  const jobs: { file: string; subs: Set<string> }[] = [];
  for (const g of groups) {
    if (!g) continue;
    const subs = new Set(
      g.files.subagentFiles.map((f) => path.relative(g.dir, f).split(path.sep)[0])
    );
    for (const f of g.files.sessionFiles) jobs.push({ file: f, subs });
    for (const f of g.files.subagentFiles) jobs.push({ file: f, subs: new Set<string>() });
  }
  const since = o.fromMs - o.lookbackMs;
  const scanned = await mapWithConcurrency(jobs, 8, async (j) => {
    const st = await fs.promises.stat(j.file);
    // untouched since before the window — cannot hold a window event
    if (st.mtimeMs < since) return null;
    return scanFile(j.file, o, j.subs);
  });
  // scans finish in completion order — a canonical row order keeps events and
  // tables identical from run to run
  const rows = scanned
    .filter((r): r is RowOut => r !== null)
    .sort(
      (x, y) =>
        x.project.localeCompare(y.project) ||
        x.sessionId.localeCompare(y.sessionId) ||
        (x.agent ?? '').localeCompare(y.agent ?? '')
    );
  return { rows, listed: jobs.length };
}

// =============================================================================
// Stats
// =============================================================================

const merge = (a: Acc, b: Acc): Acc => {
  const errorsByKey = { ...a.errorsByKey };
  for (const [k, n] of Object.entries(b.errorsByKey)) errorsByKey[k] = (errorsByKey[k] ?? 0) + n;
  return {
    completed: a.completed + b.completed,
    linked: a.linked + b.linked,
    linkedAttempts: a.linkedAttempts + b.linkedAttempts,
    lateAttempts: a.lateAttempts + b.lateAttempts,
    failedAttempts: a.failedAttempts + b.failedAttempts,
    failedDigests: a.failedDigests + b.failedDigests,
    pendingAttempts: a.pendingAttempts + b.pendingAttempts,
    pendingDigests: a.pendingDigests + b.pendingDigests,
    digests: a.digests + b.digests,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreation: a.cacheCreation + b.cacheCreation,
    input: a.input + b.input,
    output: a.output + b.output,
    errors: a.errors + b.errors,
    retryEvents: a.retryEvents + b.retryEvents,
    errorsByKey,
    latency: [...a.latency, ...b.latency],
  };
};

const mergeAll = (accs: Acc[]): Acc => accs.reduce<Acc>((acc, a) => merge(acc, a), newAcc());

export function toStat(a: Acc): Stat {
  const p = percentiles(a.latency);
  const attempts = a.linkedAttempts + a.lateAttempts + a.failedAttempts + a.pendingAttempts;
  return {
    completed: a.completed,
    linked: a.linked,
    attempts,
    digests: a.digests,
    retries: attempts - a.digests,
    linkedAttempts: a.linkedAttempts,
    lateAttempts: a.lateAttempts,
    failedAttempts: a.failedAttempts,
    failedDigests: a.failedDigests,
    pendingAttempts: a.pendingAttempts,
    pendingDigests: a.pendingDigests,
    cacheRead: a.cacheRead,
    cacheCreation: a.cacheCreation,
    input: a.input,
    output: a.output,
    inputSide: inputSideTokens({
      input_tokens: a.input,
      cache_read_input_tokens: a.cacheRead,
      cache_creation_input_tokens: a.cacheCreation,
    }),
    uncachedPlusOutput: a.input + a.output,
    errors: a.errors,
    retryEvents: a.retryEvents,
    errorsByKey: { ...a.errorsByKey },
    latency: p
      ? {
          p50: Math.round(p.p50),
          p95: Math.round(p.p95),
          max: a.latency.reduce((x, y) => Math.max(x, y), 0),
        }
      : null,
  };
}

const EMPTY_STAT: Stat = toStat(newAcc());
const rowStat = (r: RowOut): Stat => toStat(mergeAll([...r.acc.values()]));
const rowsStat = (rows: RowOut[]): Stat =>
  toStat(mergeAll(rows.flatMap((r) => [...r.acc.values()])));

function bucketStarts(o: ScanOpts): number[] {
  const out: number[] = [];
  for (let s = o.bucketOf(o.fromMs); s < o.toMs; s += o.bucketMs) out.push(s);
  return out;
}

// =============================================================================
// Events
// =============================================================================

interface EventOpts {
  nowMs: number;
  staleMinutes: number;
  rateMult: number;
  failAttempts: number;
}

const pctChange = (a: number, b: number): number | null =>
  a > 0 ? Math.round(((b - a) / a) * 1000) / 10 : null;

function detectEvents(rows: RowOut[], o: ScanOpts, e: EventOpts): QmEvent[] {
  const events: QmEvent[] = [];
  const cutoff = o.asOfMs ?? e.nowMs;
  const name = (r: RowOut): string => {
    const who = r.agent ? `${r.sessionId}/${r.agent}` : r.sessionId;
    return `${who} (${r.role})`;
  };

  const failed = rows
    .flatMap((r) => r.failed.filter((f) => f.attempts >= e.failAttempts).map((f) => ({ r, f })))
    .sort((x, y) => y.f.attempts - x.f.attempts)
    .slice(0, MAX_EVENTS);
  for (const { r, f } of failed) {
    events.push({
      type: 'failed_digest',
      subject: `${name(r)} digest ${short(f.digest, 12)}`,
      reason: `${f.attempts} attempts, ${f.key ?? 'error status unknown'}, no completed output as of the cutoff`,
      durationMs: f.lastTs - f.firstTs,
      top: [],
    });
  }

  for (const r of rows) {
    const stale = r.pending.filter((p) => cutoff - p.firstTs >= e.staleMinutes * 60_000);
    if (stale.length === 0) continue;
    const first = Math.min(...stale.map((p) => p.firstTs));
    events.push({
      type: 'stale_attempt',
      subject: name(r),
      reason: `${stale.reduce((s, p) => s + p.windowAttempts, 0)} attempt(s) of ${stale.length} logical request(s) with neither completion nor error for ≥ ${
        e.staleMinutes
      }m — in flight, lost, or cut off by --as-of`,
      durationMs: cutoff - first,
      top: [],
    });
  }

  // abnormal rate per bucket: input side per overlapped minute against the
  // median of the window's OTHER non-empty buckets (leave-one-out — a lone
  // burst must not become its own baseline)
  const accOf = (start: number, holders: RowOut[]): Acc | null => {
    const accs = holders.map((r) => r.acc.get(start)).filter((a): a is Acc => a !== undefined);
    return accs.length === 0 ? null : mergeAll(accs);
  };
  const rateOf = (start: number, acc: Acc): number => {
    const span = Math.min(start + o.bucketMs, o.toMs) - Math.max(start, o.fromMs);
    return span > 0 ? toStat(acc).inputSide / (span / 60_000) : 0;
  };
  const active = bucketStarts(o)
    .map((s) => {
      const holders = rows.filter((r) => r.acc.get(s) !== undefined);
      const acc = accOf(s, holders);
      return acc && acc.completed > 0 ? { start: s, acc, holders, rate: rateOf(s, acc) } : null;
    })
    .filter((x): x is { start: number; acc: Acc; holders: RowOut[]; rate: number } => x !== null);
  for (const cur of active) {
    const others = active
      .filter((x) => x !== cur)
      .map((x) => x.rate)
      .sort((x, y) => x - y);
    const baseline = others.length ? others[Math.floor(others.length / 2)] : 0;
    if (baseline <= 0 || cur.rate <= baseline * e.rateMult) continue;
    const top = cur.holders
      .map((r) => ({
        session: short(r.agent ?? r.sessionId, 12),
        role: r.role,
        value: toStat(r.acc.get(cur.start)!).inputSide,
      }))
      .sort((x, y) => y.value - x.value)
      .slice(0, 3);
    events.push({
      type: 'abnormal_rate',
      subject: `bucket ${formatLocal(o.tz, cur.start)}`,
      reason: `input incl. cache ${mtok(cur.rate)}/min vs median ${mtok(baseline)}/min of the window's other buckets (×${(
        cur.rate / baseline
      ).toFixed(1)}), ${cur.acc.completed} calls`,
      durationMs: o.bucketMs,
      top,
    });
  }

  const unlinked = rows.reduce((s, r) => s + r.gaps.unlinkedCalls, 0);
  if (unlinked > 0) {
    events.push({
      type: 'carrier_gap',
      subject: `${rows.filter((r) => r.gaps.unlinkedCalls > 0).length} transcript(s)`,
      reason: `${unlinked} completed call(s) carry no api-request link — attempts and retries are unknown for them`,
      durationMs: null,
      top: [],
    });
  }
  const disordered = rows.filter((r) => r.gaps.disorder > 0);
  if (disordered.length > 0) {
    events.push({
      type: 'ingestion_disorder',
      subject: `${disordered.length} transcript(s), ${disordered.reduce((s, r) => s + r.gaps.disorder, 0)} line(s)`,
      reason:
        'carrier lines out of timestamp order — accounting sorts them by timestamp before the ledger sees them',
      durationMs: null,
      top: [],
    });
  }
  return events;
}

// =============================================================================
// Reports
// =============================================================================

const windowInfo = (o: { fromMs: number; toMs: number; tz: Tz }): WindowInfo => ({
  from: new Date(o.fromMs).toISOString(),
  to: new Date(o.toMs).toISOString(),
  fromLocal: formatLocal(o.tz, o.fromMs, true),
  toLocal: formatLocal(o.tz, o.toMs, true),
  minutes: Math.round(((o.toMs - o.fromMs) / 60_000) * 100) / 100,
});

export async function buildReport(o: ReportOpts): Promise<Report> {
  const { rows, listed } = await scanWindow(o);
  const bucketStat = (start: number, acc: Acc): BucketStat => ({
    ...toStat(acc),
    start: new Date(start).toISOString(),
    local: formatLocal(o.tz, start),
    partial: start < o.fromMs || start + o.bucketMs > o.toMs,
  });
  const accAt = (r: RowOut, s: number): Acc | undefined => r.acc.get(s);
  const starts = bucketStarts(o);
  const buckets = starts.map((s) =>
    bucketStat(s, mergeAll(rows.map((r) => accAt(r, s)).filter((a): a is Acc => a !== undefined)))
  );
  const sessions: SessionRow[] = rows
    .map((r) => ({
      project: r.project,
      sessionId: r.sessionId,
      agent: r.agent,
      role: r.role,
      roleSource: r.roleSource,
      models: r.models,
      provider: r.provider,
      totals: rowStat(r),
      buckets: [...r.acc].sort((x, y) => x[0] - y[0]).map(([s, a]) => bucketStat(s, a)),
    }))
    .sort(
      (x, y) =>
        y.totals.inputSide - x.totals.inputSide ||
        x.project.localeCompare(y.project) ||
        x.sessionId.localeCompare(y.sessionId)
    );
  return {
    window: {
      ...windowInfo(o),
      tz: tzLabel(o.tz),
      bucketMinutes: o.bucketMs / 60_000,
      asOf: o.asOfMs === null ? null : new Date(o.asOfMs).toISOString(),
      asOfLocal: o.asOfMs === null ? null : formatLocal(o.tz, o.asOfMs, true),
    },
    files: { listed, active: rows.length },
    buckets,
    sessions,
    totals: rowsStat(rows),
    events: detectEvents(rows, o, o),
    gaps: {
      unlinkedCalls: rows.reduce((s, r) => s + r.gaps.unlinkedCalls, 0),
      dupAttemptLines: rows.reduce((s, r) => s + r.gaps.dupAttemptLines, 0),
      unlinkedErrors: rows.reduce((s, r) => s + r.gaps.unlinkedErrors, 0),
      disorderedFiles: rows.filter((r) => r.gaps.disorder > 0).length,
    },
  };
}

export async function compareWindows(o: CompareOpts): Promise<CompareResult> {
  const bucketOf = makeBucketer(o.tz, o.bucketMs);
  const scan = async (
    fromMs: number,
    toMs: number,
    asOfMs: number | null = o.asOfMs
  ): Promise<{ rows: RowOut[]; totals: Stat }> => {
    const s = await scanWindow({
      root: o.root,
      projectDir: o.projectDir,
      fromMs,
      toMs,
      asOfMs,
      lookbackMs: o.lookbackMs,
      bucketMs: o.bucketMs,
      tz: o.tz,
      bucketOf,
      modelPrefix: o.modelPrefix,
    });
    return { rows: s.rows, totals: rowsStat(s.rows) };
  };
  const [a, b] = await Promise.all([scan(o.aFromMs, o.aToMs), scan(o.bFromMs, o.bToMs)]);
  const afterMs = o.asOfMs !== null && o.asOfMs - o.bToMs >= 1000 ? o.asOfMs : null;
  const after = afterMs === null ? null : await scan(o.bToMs, afterMs);

  const keyOf = (r: RowOut): string => `${r.project}|${r.sessionId}|${r.agent ?? ''}`;
  const joined = new Map<string, { row: RowOut; a?: Stat; b?: Stat }>();
  for (const r of a.rows) joined.set(keyOf(r), { row: r, a: rowStat(r) });
  for (const r of b.rows) {
    const e = joined.get(keyOf(r));
    if (e) e.b = rowStat(r);
    else joined.set(keyOf(r), { row: r, b: rowStat(r) });
  }
  const sessions: CompareSessionRow[] = [...joined.values()]
    .map((e) => ({
      project: e.row.project,
      sessionId: e.row.sessionId,
      agent: e.row.agent,
      role: e.row.role,
      a: e.a ?? EMPTY_STAT,
      b: e.b ?? EMPTY_STAT,
    }))
    .sort(
      (x, y) =>
        y.a.inputSide + y.b.inputSide - (x.a.inputSide + x.b.inputSide) ||
        x.project.localeCompare(y.project) ||
        x.sessionId.localeCompare(y.sessionId)
    );

  const ev: EventOpts = {
    nowMs: o.nowMs,
    staleMinutes: o.staleMinutes,
    rateMult: o.rateMult,
    failAttempts: o.failAttempts,
  };
  const scope = (fromMs: number, toMs: number): ScanOpts => ({ ...o, fromMs, toMs, bucketOf });
  // file-level events (carrier gap, ingestion order) come from window B's scan only
  const afterEvents: QmEvent['type'][] = ['failed_digest', 'stale_attempt', 'abnormal_rate'];
  const seenEvents = new Set<string>();
  const events = [
    ...detectEvents(b.rows, scope(o.bFromMs, o.bToMs), ev),
    ...(after
      ? detectEvents(after.rows, scope(o.bToMs, afterMs!), ev).filter((e) =>
          afterEvents.includes(e.type)
        )
      : []),
  ].filter((e) => {
    const key = `${e.type}|${e.subject}|${e.reason}`;
    if (seenEvents.has(key)) return false;
    seenEvents.add(key);
    return true;
  });

  let provider: CompareResult['provider'] = null;
  const labels = [...PROVIDER_LABELS];
  if (o.samplesText !== null) {
    const { samples, errors } = parseSamplesText(o.samplesText, o.samplesMtime);
    // a replay's "now" is the cutoff it was replayed to
    labels.push(...errors, ...sampleEvents(samples, o.asOfMs ?? o.nowMs, o.staleMinutes));
    let recon: Recon | null = null;
    const s = [...samples].reverse().find((x) => x.usage?.window.start && x.usage?.window.end);
    if (s?.usage) {
      const fromMs = Date.parse(s.usage.window.start!);
      const toMs = Date.parse(s.usage.window.end!);
      // the provider figure is as of the sample time — cut the ledger there too
      const local = await scan(fromMs, toMs, s.sampledAtMs ?? o.asOfMs);
      recon = reconcile(s, {
        attempts: local.totals.attempts,
        failedAttempts: local.totals.failedAttempts,
        pendingAttempts: local.totals.pendingAttempts,
        completed: local.totals.completed,
      });
      if (!recon)
        labels.push('provider usage states no window — the ledger was not aligned with it');
    }
    provider = { samples, deltas: sampleDeltas(samples), recon };
  }

  return {
    tz: tzLabel(o.tz),
    asOf: o.asOfMs === null ? null : new Date(o.asOfMs).toISOString(),
    asOfLocal: o.asOfMs === null ? null : formatLocal(o.tz, o.asOfMs, true),
    a: { ...windowInfo({ fromMs: o.aFromMs, toMs: o.aToMs, tz: o.tz }), totals: a.totals },
    b: { ...windowInfo({ fromMs: o.bFromMs, toMs: o.bToMs, tz: o.tz }), totals: b.totals },
    after:
      after && afterMs !== null
        ? { ...windowInfo({ fromMs: o.bToMs, toMs: afterMs, tz: o.tz }), totals: after.totals }
        : null,
    delta: {
      completedPct: pctChange(a.totals.completed, b.totals.completed),
      inputSidePct: pctChange(a.totals.inputSide, b.totals.inputSide),
      uncachedPlusOutputPct: pctChange(a.totals.uncachedPlusOutput, b.totals.uncachedPlusOutput),
    },
    sessions,
    provider,
    events,
    labels,
  };
}

// =============================================================================
// Output
// =============================================================================

const mtok = (n: number): string => `${(n / 1e6).toFixed(3)}M`;
const pct = (n: number | null): string => (n === null ? '—' : `${n > 0 ? '+' : ''}${n}%`);
const n01 = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));

function durText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const errorsText = (s: Stat): string =>
  Object.entries(s.errorsByKey)
    .sort((x, y) => y[1] - x[1])
    .map(([k, n]) => `${k}×${n}`)
    .join(' ');

function eventLines(events: QmEvent[]): string[] {
  const L: string[] = [];
  for (const e of events) {
    const duration = e.durationMs !== null ? ` (duration ${durText(e.durationMs)})` : '';
    L.push(`${pad(e.type, 18)} ${e.subject} — ${e.reason}${duration}`);
    if (e.top.length > 0) {
      const top = e.top.map((t) => `${t.session} ${t.role} ${mtok(t.value)}`).join(' · ');
      L.push(`${pad('', 18)} top: ${top}`);
    }
  }
  return L;
}

export function formatReport(r: Report, top = 20): string[] {
  const w = r.window;
  const L: string[] = [
    `quota-monitor buckets  ${w.fromLocal} → ${w.toLocal} (${w.tz}) · ${n01(w.minutes)} min · bucket ${n01(w.bucketMinutes)}m · as-of ${w.asOfLocal ?? 'none'}`,
    `transcripts: ${r.files.active} active of ${r.files.listed} listed`,
    '',
    `${pad('BUCKET (' + w.tz + ')', 20)}${padL('DONE', 6)}${padL('ATTEM', 6)}${padL('RETRY', 6)}${padL('FAIL', 6)}${padL('PEND', 6)}${padL('INCL.CACHE', 12)}${padL('CACHE-READ', 12)}${padL('CACHE-CR', 11)}${padL('UNC-IN', 11)}${padL('OUTPUT', 11)}${padL('ERR', 5)}`,
  ];
  const bucketRow = (label: string, s: Stat): string =>
    `${pad(label, 20)}${padL(n01(s.completed), 6)}${padL(n01(s.attempts), 6)}${padL(n01(s.retries), 6)}${padL(n01(s.failedAttempts), 6)}${padL(n01(s.pendingAttempts), 6)}${padL(mtok(s.inputSide), 12)}${padL(mtok(s.cacheRead), 12)}${padL(mtok(s.cacheCreation), 11)}${padL(mtok(s.input), 11)}${padL(mtok(s.output), 11)}${padL(n01(s.errors), 5)}`;
  for (const b of r.buckets) L.push(bucketRow(`${b.local.slice(11)}${b.partial ? ' ~' : ''}`, b));
  L.push(bucketRow('TOTAL', r.totals));
  L.push(
    '(~ = bucket cut by the window edge · ATTEM = attempts by request time · RETRY = repeated request digest · FAIL = attempts that ended in a request error · PEND = attempts with neither completion nor error · ERR = terminal request errors)'
  );
  if (Object.keys(r.totals.errorsByKey).length > 0)
    L.push(`errors by status:providerCode: ${errorsText(r.totals)}`);
  if (r.totals.latency)
    L.push(
      `latency attempt → final line: p50 ${durText(r.totals.latency.p50)} · p95 ${durText(r.totals.latency.p95)} · max ${durText(r.totals.latency.max)}`
    );

  L.push(
    '',
    `per session / role — top ${top} of ${r.sessions.length} by input incl. cache (full native session ids: --json)`
  );
  L.push(
    `${pad('SESSION', 14)}${pad('ROLE', 13)}${pad('SOURCE', 13)}${padL('DONE', 6)}${padL('ATTEM', 6)}${padL('RETRY', 6)}${padL('FAIL', 6)}${padL('INCL.CACHE', 12)}${padL('ERR', 5)}  ${pad('MODELS', 20)}PROVIDER`
  );
  for (const s of r.sessions.slice(0, top)) {
    const t = s.totals;
    const provider = s.provider
      ? `${s.provider.provider}/${s.provider.credential}`
      : 'not observed';
    L.push(
      `${pad(short(s.agent ?? s.sessionId, 12), 14)}${pad(s.role, 13)}${pad(s.roleSource, 13)}${padL(n01(t.completed), 6)}${padL(n01(t.attempts), 6)}${padL(n01(t.retries), 6)}${padL(n01(t.failedAttempts), 6)}${padL(mtok(t.inputSide), 12)}${padL(n01(t.errors), 5)}  ${pad(short(s.models.join(','), 18), 20)}${provider}`
    );
  }

  const gaps = [
    r.gaps.unlinkedCalls > 0
      ? `${r.gaps.unlinkedCalls} completed call(s) without api-request link — attempts/retries unknown (older transcript format?)`
      : null,
    r.gaps.dupAttemptLines > 0
      ? `${r.gaps.dupAttemptLines} re-logged api-request line(s) collapsed into their attempt`
      : null,
    r.gaps.unlinkedErrors > 0
      ? `${r.gaps.unlinkedErrors} request-error line(s) not linked to any attempt`
      : null,
    r.gaps.disorderedFiles > 0
      ? `${r.gaps.disorderedFiles} transcript(s) with carrier lines out of timestamp order (sorted before accounting)`
      : null,
    r.totals.pendingAttempts > 0
      ? `${r.totals.pendingAttempts} pending attempt(s) — outcome not yet observable in the transcripts`
      : null,
    r.totals.lateAttempts > 0
      ? `${r.totals.lateAttempts} attempt(s) of requests still unfinished at the window edge that finished later`
      : null,
  ].filter((x): x is string => x !== null);
  L.push('', 'gaps:');
  if (gaps.length === 0) L.push('  none');
  for (const g of gaps) L.push(`  ${g}`);

  L.push('', `events (${r.events.length}):`);
  if (r.events.length === 0) L.push('  none');
  for (const e of eventLines(r.events)) L.push(`  ${e}`);
  return L;
}

export function formatCompare(c: CompareResult, top = 20): string[] {
  const A = c.a.totals;
  const B = c.b.totals;
  const L: string[] = [
    `quota-monitor compare  A: ${c.a.fromLocal} → ${c.a.toLocal}   B: ${c.b.fromLocal} → ${c.b.toLocal}   (${n01(c.a.minutes)} min each, ${c.tz}) · as-of ${c.asOfLocal ?? 'none'}`,
    '',
    `${pad('METRIC', 40)}${padL('A', 14)}${padL('B', 14)}   A→B`,
  ];
  const row = (
    label: string,
    a: number,
    b: number,
    fmt: (n: number) => string,
    d: number | null = null
  ): void => {
    L.push(`${pad(label, 40)}${padL(fmt(a), 14)}${padL(fmt(b), 14)}   ${pct(d)}`);
  };
  const count = (n: number): string => String(n);
  const pair = (label: string, a: [number, number], b: [number, number]): string => {
    const cells = [a, b].map(([n, d]) => padL(`${n}/${d}`, 14)).join('');
    return `${pad(label, 40)}${cells}   —`;
  };
  row('completed distinct calls', A.completed, B.completed, count, c.delta.completedPct);
  row('attempts (request time in window)', A.attempts, B.attempts, count);
  row('  retries (repeated request digest)', A.retries, B.retries, count);
  row('  of calls finished in the window', A.linkedAttempts, B.linkedAttempts, count);
  row('  of calls finished after the window', A.lateAttempts, B.lateAttempts, count);
  L.push(
    pair(
      '  failed: attempts / logical requests',
      [A.failedAttempts, A.failedDigests],
      [B.failedAttempts, B.failedDigests]
    )
  );
  L.push(
    pair(
      '  pending: attempts / logical requests',
      [A.pendingAttempts, A.pendingDigests],
      [B.pendingAttempts, B.pendingDigests]
    )
  );
  row('calls without api-request link', A.completed - A.linked, B.completed - B.linked, count);
  row('cache read', A.cacheRead, B.cacheRead, mtok);
  row('cache creation', A.cacheCreation, B.cacheCreation, mtok);
  row('uncached input', A.input, B.input, mtok);
  row('output', A.output, B.output, mtok);
  row('input incl. cache', A.inputSide, B.inputSide, mtok, c.delta.inputSidePct);
  row(
    'uncached input + output',
    A.uncachedPlusOutput,
    B.uncachedPlusOutput,
    mtok,
    c.delta.uncachedPlusOutputPct
  );
  row('terminal request errors', A.errors, B.errors, count);
  L.push(
    `${pad('  by status:providerCode', 40)}${padL(errorsText(A) || '—', 14)}${padL(errorsText(B) || '—', 14)}`
  );
  const latency = (s: Stat): string =>
    s.latency ? `${durText(s.latency.p50)} / ${durText(s.latency.p95)}` : '—';
  L.push(
    `${pad('latency attempt → final line p50 / p95', 40)}${padL(latency(A), 14)}${padL(latency(B), 14)}`
  );
  if (c.after) {
    const t = c.after.totals;
    L.push(
      `after B until as-of (${n01(c.after.minutes)} min): ${count(t.completed)} completed · ${count(t.attempts)} attempts (${count(t.retries)} retries) · failed ${count(t.failedAttempts)} attempts / ${count(t.failedDigests)} logical requests · pending ${count(t.pendingAttempts)}`
    );
  }

  L.push('', `per session / role — top ${top} of ${c.sessions.length} (DONE / INCL.CACHE, A → B)`);
  for (const s of c.sessions.slice(0, top)) {
    L.push(
      `${pad(short(s.agent ?? s.sessionId, 12), 14)}${pad(s.role, 13)}${padL(String(s.a.completed), 5)} ${padL(mtok(s.a.inputSide), 11)}  →  ${padL(String(s.b.completed), 5)} ${padL(mtok(s.b.inputSide), 11)}   ${short(s.project, 40)}`
    );
  }

  if (c.provider) {
    L.push(
      '',
      'provider — a separate source, as reported (never per-session charges, never spread over buckets):'
    );
    L.push(...formatSamples(c.provider.samples).map((x) => `  ${x}`));
    for (const d of c.provider.deltas) {
      const text = deltaText(d);
      L.push(`  Δ ${d.from ?? 'unknown'} → ${d.to ?? 'unknown'}: ${text}`);
    }
    const r = c.provider.recon;
    if (r) {
      const tokens = r.providerTokens === null ? 'unknown' : mtok(r.providerTokens);
      L.push(
        `  usage ${r.window?.start ?? 'unknown'} → ${r.window?.end ?? 'unknown'} as reported: ${r.providerCalls ?? 'unknown'} calls / ${tokens} tokens`
      );
      const unattributed = r.unattributedCalls === null ? 'unknown' : String(r.unattributedCalls);
      L.push(
        `  local ledger over that window: ${r.localAttempts} attempts = ${r.localLinkedAttempts} behind ${r.localCompleted} finished calls + ${r.localFailedAttempts} failed + ${r.localPendingAttempts} pending · unattributed: ${unattributed} calls`
      );
    }
  }
  for (const label of c.labels) L.push(`  · ${label}`);

  L.push('', `events (${c.events.length}):`);
  if (c.events.length === 0) L.push('  none');
  for (const e of eventLines(c.events)) L.push(`  ${e}`);
  return L;
}

/** One measured delta between provider samples — never an estimate. */
function deltaText(d: ReturnType<typeof sampleDeltas>[number]): string {
  if (d.reset) return 'RESET — quota percentage dropped, new provider window';
  if (d.deltaPct === null) return 'not measurable (missing quota percentage or capture time)';
  const sign = d.deltaPct > 0 ? '+' : '';
  return `${sign}${d.deltaPct} pts in ${n01(d.minutes ?? 0)} min (${n01(d.pctPerMin ?? 0)} pts/min, measured)`;
}

const usageText = (s: ProviderSample): string => {
  if (s.error) return `ERROR — ${s.error}`;
  if (!s.usage) return 'not in sample';
  const tokens =
    s.usage.totalTokens ??
    (s.usage.inputTokens !== null && s.usage.outputTokens !== null
      ? s.usage.inputTokens + s.usage.outputTokens
      : null);
  const w = s.usage.window;
  const window = w.start && w.end ? ` (${w.start} → ${w.end})` : ' (window unknown)';
  return `${s.usage.calls ?? '?'} calls / ${tokens === null ? '?' : mtok(tokens)} tokens${window}`;
};

export function formatSamples(samples: ProviderSample[]): string[] {
  const L = [
    `${pad('SAMPLED AT', 26)}${padL('QUOTA', 8)}  ${pad('RESET', 27)}${pad('PLAN', 12)}${pad('TARIFF', 10)}USAGE`,
  ];
  for (const s of samples) {
    const quota = s.quotaPct === null ? 'unknown' : `${s.quotaPct}%`;
    L.push(
      `${pad(s.sampledAt ?? 'unknown', 26)}${padL(quota, 8)}  ${pad(s.resetAt ?? 'unknown', 27)}${pad(s.plan, 12)}${pad(s.tariffVersion, 10)}${usageText(s)}`
    );
  }
  return L;
}

// =============================================================================
// Args + entry
// =============================================================================

const USAGE = `quota-monitor — 10-minute per-session quota monitoring and provider reconciliation
Commands:
  buckets   --from T --to T | --to T --minutes N    table per 10-minute bucket and session
  compare   --a-to T --b-to T --minutes N           two equal windows side by side
  provider  --samples FILE                          provider quota samples (separate source)
Flags:
  --root <dir>          transcripts root (default ~/.claude/projects)
  --project <dir>       one project directory instead of all
  --as-of <time>        replay the corpus as it was at this instant
  --bucket-minutes N    bucket size for buckets (default 10)
  --tz <IANA|+HH:MM>    bucket zone and zone-local time input (default: system)
  --samples FILE        provider samples: JSON array / JSONL / read-only monitor stdout
  --model <prefix>      only calls of models starting with this prefix
  --stale-minutes N     pending-attempt age that raises a stale event (default 10)
  --rate-mult N         input-side rate multiple of the other buckets' median that raises an event (default 5)
  --fail-attempts N     failed attempts per digest that raise an event (default 3)
  --top N               session rows in the table (default 20)
  --json                machine-readable output
Times: ISO-8601 (…Z / ±HH:MM) or zone-local "YYYY-MM-DD HH:mm[:ss]" read in --tz.
It launches and stops nothing, calls no network: provider figures come only from --samples.`;

export interface QmArgs {
  command: 'buckets' | 'compare' | 'provider' | null;
  from: string | null;
  to: string | null;
  minutes: number | null;
  aFrom: string | null;
  aTo: string | null;
  bFrom: string | null;
  bTo: string | null;
  asOf: string | null;
  samples: string | null;
  bucketMinutes: number;
  tz: string | null;
  root: string | null;
  project: string | null;
  model: string | null;
  staleMinutes: number;
  rateMult: number;
  failAttempts: number;
  top: number;
  json: boolean;
  error?: string;
}

const COMMANDS = new Set(['buckets', 'compare', 'provider']);
type StrField =
  | 'from'
  | 'to'
  | 'aFrom'
  | 'aTo'
  | 'bFrom'
  | 'bTo'
  | 'asOf'
  | 'samples'
  | 'tz'
  | 'root'
  | 'project'
  | 'model';
type NumField = 'minutes' | 'bucketMinutes' | 'staleMinutes' | 'rateMult' | 'failAttempts' | 'top';
const STRING_FLAGS: Record<string, StrField> = {
  '--from': 'from',
  '--to': 'to',
  '--a-from': 'aFrom',
  '--a-to': 'aTo',
  '--b-from': 'bFrom',
  '--b-to': 'bTo',
  '--as-of': 'asOf',
  '--samples': 'samples',
  '--tz': 'tz',
  '--root': 'root',
  '--project': 'project',
  '--model': 'model',
};
/** flag → [field, inclusive lower bound] */
const NUM_FLAGS: Record<string, [field: NumField, min: number]> = {
  '--minutes': ['minutes', 0.01],
  '--bucket-minutes': ['bucketMinutes', 1],
  '--stale-minutes': ['staleMinutes', 0],
  '--rate-mult': ['rateMult', 0.01],
  '--fail-attempts': ['failAttempts', 1],
  '--top': ['top', 1],
};

export function parseQuotaMonitorArgs(argv: string[]): QmArgs {
  const o: QmArgs = {
    command: null,
    from: null,
    to: null,
    minutes: null,
    aFrom: null,
    aTo: null,
    bFrom: null,
    bTo: null,
    asOf: null,
    samples: null,
    bucketMinutes: 10,
    tz: null,
    root: null,
    project: null,
    model: null,
    staleMinutes: 10,
    rateMult: 5,
    failAttempts: 3,
    top: 20,
    json: false,
  };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    const { value, next } = takeFlagValue(argv, i);
    if (!a.startsWith('--')) {
      if (o.command === null && COMMANDS.has(a)) o.command = a as QmArgs['command'];
      else o.error ??= `unexpected argument: '${a}' (see --help)`;
      i += 1;
    } else if (a === '--json') {
      o.json = true;
      i += 1;
    } else if (a in STRING_FLAGS) {
      if (value === '') o.error ??= `${a} expects a value`;
      else o[STRING_FLAGS[a]] = value;
      i = next;
    } else {
      const n = Number(value);
      const spec = NUM_FLAGS[a];
      if (!spec) o.error ??= `unknown flag: '${a}' (see --help)`;
      else if (value === '' || !Number.isFinite(n) || n < spec[1])
        o.error ??= `${a} expects a number >= ${spec[1]}, got '${value || '(missing)'}'`;
      else o[spec[0]] = n;
      i = next;
    }
  }
  return o;
}

export interface RunDeps {
  nowMs: number;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

/** Runs one command end to end; returns the process exit code. */
export async function run(args: QmArgs, deps: Partial<RunDeps> = {}): Promise<number> {
  const out = deps.stdout ?? ((s: string) => console.log(s));
  const err = deps.stderr ?? ((s: string) => console.error(s));
  const nowMs = deps.nowMs ?? Date.now();
  const fail = (msg: string): number => {
    err(msg);
    return 1;
  };
  if (args.error) return fail(args.error);
  const tz = parseTz(args.tz);
  if (!tz) return fail(`unknown time zone: '${args.tz ?? ''}' (IANA name or +HH:MM)`);

  let samplesText: string | null = null;
  let samplesMtime: string | null = null;
  if (args.samples !== null) {
    try {
      samplesText = fs.readFileSync(args.samples, 'utf8');
      samplesMtime = new Date(fs.statSync(args.samples).mtimeMs).toISOString();
    } catch (e) {
      return fail(`cannot read --samples ${args.samples}: ${String(e)}`);
    }
  }

  if (args.command === 'provider') {
    if (samplesText === null) return fail('provider requires --samples FILE');
    const { samples, errors } = parseSamplesText(samplesText, samplesMtime);
    if (args.json) {
      out(
        JSON.stringify(
          {
            samples,
            deltas: sampleDeltas(samples),
            events: [...errors, ...sampleEvents(samples, nowMs, args.staleMinutes)],
            labels: PROVIDER_LABELS,
          },
          null,
          2
        )
      );
    } else {
      out(
        [
          ...formatSamples(samples),
          '',
          ...sampleEvents(samples, nowMs, args.staleMinutes),
          ...PROVIDER_LABELS.map((l) => `· ${l}`),
        ].join('\n')
      );
    }
    return 0;
  }
  if (args.command !== 'buckets' && args.command !== 'compare')
    return fail('expected a command: buckets | compare | provider (see --help)');

  const problems: string[] = [];
  const time = (s: string | null, flag: string): number | null => {
    if (s === null) return null;
    const v = parseTime(s, tz);
    if (v === null) problems.push(`${flag}: cannot parse time '${s}'`);
    return v;
  };
  const asOfMs = time(args.asOf, '--as-of');
  if (asOfMs === null && args.asOf !== null) return fail(problems[0]);
  let projectDir: string | undefined;
  if (args.project !== null) {
    projectDir =
      args.root !== null ? path.resolve(args.root, args.project) : resolveProjectDir(args.project);
  }
  const base = {
    root: args.root ?? getProjectsBasePath(),
    projectDir,
    asOfMs,
    lookbackMs: LOOKBACK_MS,
    bucketMs: Math.round(args.bucketMinutes * 60_000),
    tz,
    modelPrefix: args.model ?? undefined,
    nowMs,
    staleMinutes: args.staleMinutes,
    rateMult: args.rateMult,
    failAttempts: args.failAttempts,
  };

  if (args.command === 'buckets') {
    let toMs = time(args.to, '--to');
    let fromMs = time(args.from, '--from');
    // a malformed bound is an error, never a bound silently replaced by a default
    if (problems.length > 0) return fail(problems[0]);
    if (toMs === null && args.minutes !== null) toMs = nowMs; // --minutes N alone: the last N minutes
    if (fromMs === null && args.minutes !== null && toMs !== null)
      fromMs = toMs - args.minutes * 60_000;
    if (toMs === null || fromMs === null)
      return fail('buckets needs --from and --to, or --to T --minutes N (see --help)');
    if (fromMs >= toMs) return fail('--from must be earlier than --to');
    const report = await buildReport({
      ...base,
      fromMs,
      toMs,
      bucketOf: makeBucketer(tz, base.bucketMs),
    });
    out(args.json ? JSON.stringify(report, null, 2) : formatReport(report, args.top).join('\n'));
    return 0;
  }

  // compare: two equal windows, each ending at its anchor instant
  let aTo = time(args.aTo, '--a-to');
  let bTo = time(args.bTo, '--b-to');
  let aFrom = time(args.aFrom, '--a-from');
  let bFrom = time(args.bFrom, '--b-from');
  if (problems.length > 0) return fail(problems[0]);
  if ((aTo === null || bTo === null) && args.minutes !== null && samplesText !== null) {
    // windows end where the two provider samples were taken
    const times = parseSamplesText(samplesText, samplesMtime)
      .samples.map((s) => s.sampledAtMs)
      .filter((x): x is number => x !== null);
    if (times.length === 2) [aTo, bTo] = times;
    else
      return fail(
        'compare: --samples must hold exactly two time-known samples to anchor the windows (or pass --a-to/--b-to)'
      );
  }
  if (aTo !== null && bTo !== null && args.minutes !== null && aFrom === null && bFrom === null) {
    aFrom = aTo - args.minutes * 60_000;
    bFrom = bTo - args.minutes * 60_000;
  }
  if (aTo === null || bTo === null || aFrom === null || bFrom === null)
    return fail('compare needs --a-to T --b-to T --minutes N (or four explicit bounds)');
  if (Math.abs(aTo - aFrom - (bTo - bFrom)) > 1000)
    return fail('compare windows must have the same length');
  const result = await compareWindows({
    ...base,
    aFromMs: aFrom,
    aToMs: aTo,
    bFromMs: bFrom,
    bToMs: bTo,
    samplesText,
    samplesMtime,
  });
  out(args.json ? JSON.stringify(result, null, 2) : formatCompare(result, args.top).join('\n'));
  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (wantsHelp(argv) || argv.length === 0) {
    console.log(USAGE);
    return;
  }
  process.exitCode = await run(parseQuotaMonitorArgs(argv));
}

if (isDirectRun(import.meta.url))
  void main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
