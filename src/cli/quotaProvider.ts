/**
 * Provider quota samples for quota-monitor (issue #156).
 *
 * No network and no credentials here: a sample is whatever the EXISTING
 * read-only usage monitor observed (zai-coding-plugins query-usage.mjs — GET
 * requests to the provider's usage endpoints, no inference). This module only
 * parses, diffs and reconciles those samples against the local ledger.
 *
 * Hard rules (issue contract):
 *  - provider hourly totals are a separate source: never spread over buckets,
 *    never presented as per-session charges;
 *  - anything the sample does not state is reported as "unknown" (plan, tariff
 *    version, reset time, sample time), never defaulted;
 *  - provider − local is labelled unattributed: other machines/keys, delayed
 *    ingestion and failed attempts all land there — not proof of duplicate
 *    billing.
 */

export interface UsageTotals {
  calls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface ProviderSample {
  /** when the monitor read the provider — null = not recorded (unknown) */
  sampledAt: string | null;
  sampledAtMs: number | null;
  /** platform label the monitor printed (e.g. "ZAI") — null = not observed */
  source: string | null;
  /** 5-hour token quota percentage as reported — null = not in the sample */
  quotaPct: number | null;
  /** reset / window end as observed in the sample — null = unknown */
  resetAt: string | null;
  /** "unknown" unless the sample states it (legacy V1 / legacy V2 / credit …) */
  plan: string;
  /** "unknown" unless the sample states it — never hardcoded across accounts */
  tariffVersion: string;
  /** provider-side model usage as reported (an hourly aggregate, not a
   * ten-minute sample) — null = not in the sample or shape not recognized */
  usage: (UsageTotals & { window: { start: string | null; end: string | null } }) | null;
  /** the monitor itself failed for this sample (API unavailable, no token…) */
  error: string | null;
}

export interface SampleDelta {
  from: string | null;
  to: string | null;
  minutes: number | null;
  /** measured percentage points — never estimated; null across a reset or when a time is unknown */
  deltaPct: number | null;
  pctPerMin: number | null;
  /** the percentage dropped or the previous sample’s reported reset was crossed */
  reset: boolean;
}

export interface Recon {
  window: { start: string; end: string } | null;
  providerCalls: number | null;
  providerTokens: number | null;
  /** every local attempt in the window: behind finished calls + failed + pending */
  localAttempts: number;
  /** attempts of the logical requests that completed */
  localLinkedAttempts: number;
  localCompleted: number;
  localFailedAttempts: number;
  localPendingAttempts: number;
  /** providerCalls − localAttempts — unattributed, see the module header */
  unattributedCalls: number | null;
}

/** Printed with every provider section — the labels the contract requires. */
export const PROVIDER_LABELS = [
  'plan / tariff version: unknown unless the sample states it — no weighted estimate is computed',
  'provider usage is an hourly aggregate as reported — a separate source, not per-session billing, not a ten-minute sample',
  'provider − local = unattributed: other machines/keys, delayed ingestion, failed attempts — not proof of duplicate billing',
];

const TOKEN_KEYS = {
  input: ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'],
  output: ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'],
  total: ['totalTokens', 'total_tokens'],
} as const;
const CALL_KEYS = ['calls', 'callCount', 'totalCalls', 'requests', 'requestCount', 'count'];
const RESET_KEYS = ['nextResetTime', 'resetTime', 'resetAt', 'windowEnd', 'endTime', 'nextReset'];

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function timeOf(v: unknown): string | null {
  const n = num(v);
  if (n !== null) {
    // epoch seconds vs milliseconds — both occur in provider payloads
    const date = new Date(Math.abs(n) < 1e11 ? n * 1000 : n);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return typeof v === 'string' && v.trim() !== '' && Number.isFinite(Date.parse(v)) ? v : null;
}

const emptySample = (sampledAt: string | null, source: string | null): ProviderSample => ({
  sampledAt,
  sampledAtMs:
    sampledAt !== null && Number.isFinite(Date.parse(sampledAt)) ? Date.parse(sampledAt) : null,
  source,
  quotaPct: null,
  resetAt: null,
  plan: 'unknown',
  tariffVersion: 'unknown',
  usage: null,
  error: null,
});

function sumTotals(list: (UsageTotals | null)[]): UsageTotals | null {
  const xs = list.filter((x): x is UsageTotals => x !== null);
  if (xs.length === 0) return null;
  const add = (k: keyof UsageTotals): number | null => {
    const vals = xs.map((x) => x[k]);
    return vals.every((v) => v !== null) ? vals.reduce<number>((a, v) => a + (v ?? 0), 0) : null;
  };
  return {
    calls: add('calls'),
    inputTokens: add('inputTokens'),
    outputTokens: add('outputTokens'),
    totalTokens: add('totalTokens'),
  };
}

/**
 * Token/call totals out of a provider model-usage payload of unknown shape.
 * The deepest level carrying token counters wins: a per-model entry with a
 * nested per-hour `usageDetails` is summed over the hours, not over both
 * levels. null when no token counter is found — the caller labels it unknown
 * instead of guessing.
 */
export function usageTotals(x: unknown, depth = 0): UsageTotals | null {
  if (Array.isArray(x)) return sumTotals(x.map((e) => usageTotals(e, depth + 1)));
  if (!isObj(x)) return null;
  if (depth < 6) {
    const nested = sumTotals(
      Object.values(x)
        .filter((v) => v !== null && typeof v === 'object')
        .map((v) => usageTotals(v, depth + 1))
    );
    if (nested) return nested;
  }
  const pick = (keys: readonly string[]): number | null => {
    for (const k of keys) {
      const v = num(x[k]);
      if (v !== null) return v;
    }
    return null;
  };
  const inputTokens = pick(TOKEN_KEYS.input);
  const outputTokens = pick(TOKEN_KEYS.output);
  const totalTokens = pick(TOKEN_KEYS.total);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return { calls: pick(CALL_KEYS), inputTokens, outputTokens, totalTokens };
}

/** 5-hour token quota as the payload states it — null where the payload is silent. */
function readLimits(payload: Record<string, unknown>): {
  quotaPct: number | null;
  resetAt: string | null;
} {
  const out: { quotaPct: number | null; resetAt: string | null } = {
    quotaPct: null,
    resetAt: null,
  };
  const limits = [
    payload.limits,
    isObj(payload.data) ? payload.data.limits : undefined,
    isObj(payload.quota) ? payload.quota.limits : undefined,
  ].find((v) => Array.isArray(v));
  if (!Array.isArray(limits)) return out;
  for (const item of limits) {
    if (!isObj(item)) continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if (!/TOKENS_LIMIT|5\s*Hour/i.test(type)) continue;
    out.quotaPct = num(item.percentage);
    for (const k of RESET_KEYS) {
      const t = timeOf(item[k]);
      if (t !== null) {
        out.resetAt = t;
        break;
      }
    }
  }
  return out;
}

/** One payload → ProviderSample. Accepts the raw provider payload, the
 * normalized sample { sampledAt, quota:{percentage,resetAt,plan,tariffVersion},
 * usage:{…, window} } and anything in between. */
function normalizeSample(p: Record<string, unknown>, fallbackTime: string | null): ProviderSample {
  const quota = isObj(p.quota) ? p.quota : {};
  const sampledAt =
    typeof p.sampledAt === 'string' && Number.isFinite(Date.parse(p.sampledAt))
      ? p.sampledAt
      : fallbackTime;
  const s = emptySample(sampledAt, typeof p.platform === 'string' ? p.platform : null);
  const limits = readLimits(p);
  if (limits.quotaPct !== null) s.quotaPct = limits.quotaPct;
  if (limits.resetAt !== null) s.resetAt = limits.resetAt;
  if (num(quota.percentage) !== null) s.quotaPct = num(quota.percentage);
  if (timeOf(quota.resetAt) !== null) s.resetAt = timeOf(quota.resetAt);
  const plan = p.plan ?? quota.plan;
  if (typeof plan === 'string' && plan.trim() !== '') s.plan = plan;
  const tariff = p.tariffVersion ?? quota.tariffVersion;
  if (typeof tariff === 'string' && tariff.trim() !== '') s.tariffVersion = tariff;
  const usageSrc = isObj(quota.usage) ? quota.usage : p.usage;
  const totals = usageTotals(usageSrc ?? p.modelUsage ?? p);
  if (totals) {
    const w = isObj(p.window) ? p.window : {};
    const start = timeOf(w.start ?? p.startTime);
    const end = timeOf(w.end ?? p.endTime);
    s.usage = {
      ...totals,
      window: { start, end },
    };
  }
  return s;
}

/** stdout (+ stderr) of query-usage.mjs: "Platform: …", then one
 * "<label> data:" block per endpoint. The script prints no timestamp — the
 * caller supplies the capture time or the sample stays time-unknown. */
function parseMonitorStdout(t: string, sampledAt: string | null): ProviderSample {
  const lines = t.split('\n');
  const platform = lines.find((l) => l.startsWith('Platform:'));
  const s = emptySample(sampledAt, platform ? platform.slice('Platform:'.length).trim() : null);
  const failure = lines.find((l) => l.startsWith('Error:') || l.startsWith('Request failed:'));
  if (failure) s.error = failure.trim().slice(0, 200);
  const block = (label: string): Record<string, unknown> | null => {
    // the JSON follows the "<label> data:" line, after the script's blank line
    const at = lines.findIndex((l) => l.trim() === `${label} data:`);
    const json = at === -1 ? '' : (lines.slice(at + 1).find((l) => l.trim() !== '') ?? '').trim();
    if (json === '') return null;
    try {
      const j: unknown = JSON.parse(json);
      return isObj(j) ? j : null;
    } catch {
      return null;
    }
  };
  const quota = block('Quota limit');
  if (quota) {
    const limits = readLimits(quota);
    s.quotaPct = limits.quotaPct;
    s.resetAt = limits.resetAt;
  }
  const usage = block('Model usage');
  const totals = usage ? usageTotals(usage.data ?? usage) : null;
  if (usage && totals) s.usage = { ...totals, window: { start: null, end: null } };
  if (!platform && !failure) s.error = 'unrecognized monitor output';
  return s;
}

/**
 * A sample file: JSON array / JSONL of raw provider payloads or normalized
 * samples, or the captured stdout of the read-only monitor. Malformed entries
 * become samples with `.error` set — an unavailable API is data, not a crash.
 */
export function parseSamplesText(
  text: string,
  fallbackTime: string | null = null
): { samples: ProviderSample[]; errors: string[] } {
  const t = text.trim();
  if (t === '') return { samples: [], errors: ['empty sample file'] };
  if (/^Platform:/m.test(t) || /^Error:/m.test(t) || /^Request failed:/m.test(t))
    return { samples: [parseMonitorStdout(t, fallbackTime)], errors: [] };
  let data: unknown;
  try {
    data = JSON.parse(t);
  } catch {
    try {
      data = t
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as unknown);
    } catch {
      return {
        samples: [],
        errors: ['sample file is neither JSON, JSONL nor read-only monitor output'],
      };
    }
  }
  const items = Array.isArray(data) ? data : [data];
  const errors: string[] = [];
  const samples = items.map((item, i) => {
    if (!isObj(item)) {
      errors.push(`entry ${i + 1}: not an object`);
      return { ...emptySample(fallbackTime, null), error: 'malformed sample entry' };
    }
    return normalizeSample(item, fallbackTime);
  });
  // capture order — a file is not guaranteed chronological, and the compare
  // windows, the deltas and the staleness check all read the series in order.
  // Samples without a capture time keep their file order after the dated ones.
  const rank = (s: ProviderSample): number => s.sampledAtMs ?? Number.MAX_SAFE_INTEGER;
  return { samples: [...samples].sort((x, y) => rank(x) - rank(y)), errors };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Measured deltas between consecutive time-known samples. */
export function sampleDeltas(samples: ProviderSample[]): SampleDelta[] {
  const out: SampleDelta[] = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    if (a.sampledAtMs === null || b.sampledAtMs === null) {
      out.push({
        from: a.sampledAt,
        to: b.sampledAt,
        minutes: null,
        deltaPct: null,
        pctPerMin: null,
        reset: false,
      });
      continue;
    }
    const minutes = (b.sampledAtMs - a.sampledAtMs) / 60_000;
    // A busy new window may already exceed the old reading. Count the
    // boundary once, on arrival, even if the next sample repeats it.
    const resetAt = a.resetAt === null ? null : Date.parse(a.resetAt);
    const reset =
      (resetAt !== null && a.sampledAtMs < resetAt && resetAt <= b.sampledAtMs) ||
      (a.quotaPct !== null && b.quotaPct !== null && b.quotaPct < a.quotaPct);
    const deltaPct =
      reset || a.quotaPct === null || b.quotaPct === null ? null : round2(b.quotaPct - a.quotaPct);
    out.push({
      from: a.sampledAt,
      to: b.sampledAt,
      minutes: round2(Math.abs(minutes)),
      deltaPct,
      pctPerMin: deltaPct !== null && minutes > 0 ? round2(deltaPct / minutes) : null,
      reset,
    });
  }
  return out;
}

/** Provider hourly usage against the local ledger over the same window. Null
 * when the sample carries no usage, failed, or states no window (nothing to
 * align the ledger with). */
export function reconcile(
  s: ProviderSample,
  local: {
    attempts: number;
    failedAttempts: number;
    pendingAttempts: number;
    completed: number;
  } | null
): Recon | null {
  if (!s.usage || s.error) return null;
  const { start, end } = s.usage.window;
  const window = start !== null && end !== null ? { start, end } : null;
  if (!window || !local) return null;
  const u = s.usage;
  const providerTokens =
    u.totalTokens ??
    (u.inputTokens !== null && u.outputTokens !== null ? u.inputTokens + u.outputTokens : null);
  return {
    window,
    providerCalls: u.calls,
    providerTokens,
    localAttempts: local.attempts,
    localLinkedAttempts: local.attempts - local.failedAttempts - local.pendingAttempts,
    localCompleted: local.completed,
    localFailedAttempts: local.failedAttempts,
    localPendingAttempts: local.pendingAttempts,
    unattributedCalls: u.calls !== null ? u.calls - local.attempts : null,
  };
}

/** Events over the sample series itself (strings — the CLI prints them). */
export function sampleEvents(
  samples: ProviderSample[],
  nowMs: number,
  staleMinutes: number
): string[] {
  const out: string[] = [];
  for (const s of samples) {
    if (s.error)
      out.push(
        `sample_error  ${s.sampledAt ?? 'time unknown'}  provider API unavailable: ${s.error}`
      );
    else if (s.quotaPct === null)
      out.push(
        `sample_gap  ${s.sampledAt ?? 'time unknown'}  no 5-hour quota percentage in the sample`
      );
  }
  for (const d of sampleDeltas(samples)) {
    if (d.reset)
      out.push(
        `sample_reset  ${d.from ?? 'unknown'} → ${d.to ?? 'unknown'}  new provider window — delta unavailable`
      );
  }
  const known = samples.filter((s) => s.sampledAtMs !== null);
  const last = known[known.length - 1];
  if (last && last.sampledAtMs !== null && nowMs - last.sampledAtMs > staleMinutes * 60_000)
    out.push(
      `sample_stale  latest sample ${last.sampledAt ?? 'unknown'} is ${Math.round((nowMs - last.sampledAtMs) / 60_000)}m old (stale or delayed ingestion)`
    );
  if (known.length < samples.length)
    out.push(
      `sample_gap  ${samples.length - known.length} sample(s) without a capture time — no delta can be measured for them`
    );
  return out;
}
