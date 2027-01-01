#!/usr/bin/env node
import { a as inputSideTokens, resolveProjectDir, g as getProjectsBasePath, pad, padL, short, i as isRealUserLine, b as billedRequestKey, c as createRequestLedger } from "./session-audit.js";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { i as isDirectRun, w as wantsHelp, t as takeFlagValue } from "./args.js";
import { mapWithConcurrency } from "./session-inventory.js";
import { percentiles, listSessionFiles } from "./tool-stats.js";
import "os";
import "crypto";
import "url";
const PROVIDER_LABELS = [
  "plan / tariff version: unknown unless the sample states it — no weighted estimate is computed",
  "provider usage is an hourly aggregate as reported — a separate source, not per-session billing, not a ten-minute sample",
  "provider − local = unattributed: other machines/keys, delayed ingestion, failed attempts — not proof of duplicate billing"
];
const TOKEN_KEYS = {
  input: ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"],
  output: ["outputTokens", "output_tokens", "completionTokens", "completion_tokens"],
  total: ["totalTokens", "total_tokens"]
};
const CALL_KEYS = ["calls", "callCount", "totalCalls", "requests", "requestCount", "count"];
const RESET_KEYS = ["nextResetTime", "resetTime", "resetAt", "windowEnd", "endTime", "nextReset"];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
function timeOf(v) {
  const n = num(v);
  if (n !== null) {
    const date = new Date(Math.abs(n) < 1e11 ? n * 1e3 : n);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return typeof v === "string" && v.trim() !== "" && Number.isFinite(Date.parse(v)) ? v : null;
}
const emptySample = (sampledAt, source) => ({
  sampledAt,
  sampledAtMs: sampledAt !== null && Number.isFinite(Date.parse(sampledAt)) ? Date.parse(sampledAt) : null,
  source,
  quotaPct: null,
  resetAt: null,
  plan: "unknown",
  tariffVersion: "unknown",
  usage: null,
  error: null
});
function sumTotals(list) {
  const xs = list.filter((x) => x !== null);
  if (xs.length === 0) return null;
  const add = (k) => {
    const vals = xs.map((x) => x[k]);
    return vals.every((v) => v !== null) ? vals.reduce((a, v) => a + (v ?? 0), 0) : null;
  };
  return {
    calls: add("calls"),
    inputTokens: add("inputTokens"),
    outputTokens: add("outputTokens"),
    totalTokens: add("totalTokens")
  };
}
function usageTotals(x, depth = 0) {
  if (Array.isArray(x)) return sumTotals(x.map((e) => usageTotals(e, depth + 1)));
  if (!isObj(x)) return null;
  if (depth < 6) {
    const nested = sumTotals(
      Object.values(x).filter((v) => v !== null && typeof v === "object").map((v) => usageTotals(v, depth + 1))
    );
    if (nested) return nested;
  }
  const pick = (keys) => {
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
function readLimits(payload) {
  const out = {
    quotaPct: null,
    resetAt: null
  };
  const limits = [
    payload.limits,
    isObj(payload.data) ? payload.data.limits : void 0,
    isObj(payload.quota) ? payload.quota.limits : void 0
  ].find((v) => Array.isArray(v));
  if (!Array.isArray(limits)) return out;
  for (const item of limits) {
    if (!isObj(item)) continue;
    const type = typeof item.type === "string" ? item.type : "";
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
function normalizeSample(p, fallbackTime) {
  const quota = isObj(p.quota) ? p.quota : {};
  const sampledAt = typeof p.sampledAt === "string" && Number.isFinite(Date.parse(p.sampledAt)) ? p.sampledAt : fallbackTime;
  const s = emptySample(sampledAt, typeof p.platform === "string" ? p.platform : null);
  const limits = readLimits(p);
  if (limits.quotaPct !== null) s.quotaPct = limits.quotaPct;
  if (limits.resetAt !== null) s.resetAt = limits.resetAt;
  if (num(quota.percentage) !== null) s.quotaPct = num(quota.percentage);
  if (timeOf(quota.resetAt) !== null) s.resetAt = timeOf(quota.resetAt);
  const plan = p.plan ?? quota.plan;
  if (typeof plan === "string" && plan.trim() !== "") s.plan = plan;
  const tariff = p.tariffVersion ?? quota.tariffVersion;
  if (typeof tariff === "string" && tariff.trim() !== "") s.tariffVersion = tariff;
  const usageSrc = isObj(quota.usage) ? quota.usage : p.usage;
  const totals = usageTotals(usageSrc ?? p.modelUsage ?? p);
  if (totals) {
    const w = isObj(p.window) ? p.window : {};
    const start = timeOf(w.start ?? p.startTime);
    const end = timeOf(w.end ?? p.endTime);
    s.usage = {
      ...totals,
      window: { start, end }
    };
  }
  return s;
}
function parseMonitorStdout(t, sampledAt) {
  const lines = t.split("\n");
  const platform = lines.find((l) => l.startsWith("Platform:"));
  const s = emptySample(sampledAt, platform ? platform.slice("Platform:".length).trim() : null);
  const failure = lines.find((l) => l.startsWith("Error:") || l.startsWith("Request failed:"));
  if (failure) s.error = failure.trim().slice(0, 200);
  const block = (label) => {
    const at = lines.findIndex((l) => l.trim() === `${label} data:`);
    const json = at === -1 ? "" : (lines.slice(at + 1).find((l) => l.trim() !== "") ?? "").trim();
    if (json === "") return null;
    try {
      const j = JSON.parse(json);
      return isObj(j) ? j : null;
    } catch {
      return null;
    }
  };
  const quota = block("Quota limit");
  if (quota) {
    const limits = readLimits(quota);
    s.quotaPct = limits.quotaPct;
    s.resetAt = limits.resetAt;
  }
  const usage = block("Model usage");
  const totals = usage ? usageTotals(usage.data ?? usage) : null;
  if (usage && totals) s.usage = { ...totals, window: { start: null, end: null } };
  if (!platform && !failure) s.error = "unrecognized monitor output";
  return s;
}
function parseSamplesText(text, fallbackTime = null) {
  const t = text.trim();
  if (t === "") return { samples: [], errors: ["empty sample file"] };
  if (/^Platform:/m.test(t) || /^Error:/m.test(t) || /^Request failed:/m.test(t))
    return { samples: [parseMonitorStdout(t, fallbackTime)], errors: [] };
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    try {
      data = t.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
    } catch {
      return {
        samples: [],
        errors: ["sample file is neither JSON, JSONL nor read-only monitor output"]
      };
    }
  }
  const items = Array.isArray(data) ? data : [data];
  const errors = [];
  const samples = items.map((item, i) => {
    if (!isObj(item)) {
      errors.push(`entry ${i + 1}: not an object`);
      return { ...emptySample(fallbackTime, null), error: "malformed sample entry" };
    }
    return normalizeSample(item, fallbackTime);
  });
  const rank = (s) => s.sampledAtMs ?? Number.MAX_SAFE_INTEGER;
  return { samples: [...samples].sort((x, y) => rank(x) - rank(y)), errors };
}
const round2 = (n) => Math.round(n * 100) / 100;
function sampleDeltas(samples) {
  const out = [];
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
        reset: false
      });
      continue;
    }
    const minutes = (b.sampledAtMs - a.sampledAtMs) / 6e4;
    const resetAt = a.resetAt === null ? null : Date.parse(a.resetAt);
    const reset = resetAt !== null && a.sampledAtMs < resetAt && resetAt <= b.sampledAtMs || a.quotaPct !== null && b.quotaPct !== null && b.quotaPct < a.quotaPct;
    const deltaPct = reset || a.quotaPct === null || b.quotaPct === null ? null : round2(b.quotaPct - a.quotaPct);
    out.push({
      from: a.sampledAt,
      to: b.sampledAt,
      minutes: round2(Math.abs(minutes)),
      deltaPct,
      pctPerMin: deltaPct !== null && minutes > 0 ? round2(deltaPct / minutes) : null,
      reset
    });
  }
  return out;
}
function reconcile(s, local) {
  if (!s.usage || s.error) return null;
  const { start, end } = s.usage.window;
  const window = start !== null && end !== null ? { start, end } : null;
  if (!window || !local) return null;
  const u = s.usage;
  const providerTokens = u.totalTokens ?? (u.inputTokens !== null && u.outputTokens !== null ? u.inputTokens + u.outputTokens : null);
  return {
    window,
    providerCalls: u.calls,
    providerTokens,
    localAttempts: local.attempts,
    localLinkedAttempts: local.attempts - local.failedAttempts - local.pendingAttempts,
    localCompleted: local.completed,
    localFailedAttempts: local.failedAttempts,
    localPendingAttempts: local.pendingAttempts,
    unattributedCalls: u.calls !== null ? u.calls - local.attempts : null
  };
}
function sampleEvents(samples, nowMs, staleMinutes) {
  const out = [];
  for (const s of samples) {
    if (s.error)
      out.push(
        `sample_error  ${s.sampledAt ?? "time unknown"}  provider API unavailable: ${s.error}`
      );
    else if (s.quotaPct === null)
      out.push(
        `sample_gap  ${s.sampledAt ?? "time unknown"}  no 5-hour quota percentage in the sample`
      );
  }
  for (const d of sampleDeltas(samples)) {
    if (d.reset)
      out.push(
        `sample_reset  ${d.from ?? "unknown"} → ${d.to ?? "unknown"}  new provider window — delta unavailable`
      );
  }
  const known = samples.filter((s) => s.sampledAtMs !== null);
  const last = known[known.length - 1];
  if (last && last.sampledAtMs !== null && nowMs - last.sampledAtMs > staleMinutes * 6e4)
    out.push(
      `sample_stale  latest sample ${last.sampledAt ?? "unknown"} is ${Math.round((nowMs - last.sampledAtMs) / 6e4)}m old (stale or delayed ingestion)`
    );
  if (known.length < samples.length)
    out.push(
      `sample_gap  ${samples.length - known.length} sample(s) without a capture time — no delta can be measured for them`
    );
  return out;
}
const MAX_EVENTS = 50;
const LOOKBACK_MS = 60 * 6e4;
const API_ERROR = "API Error";
function parseTz(s) {
  if (!s) return { name: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(s.trim());
  if (m) {
    const mins = Number(m[2]) * 60 + Number(m[3]);
    return { fixedMs: (m[1] === "-" ? -1 : 1) * mins * 6e4, label: `${m[1]}${m[2]}:${m[3]}` };
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: s });
    return { name: s };
  } catch {
    return null;
  }
}
const offsetCache = /* @__PURE__ */ new Map();
const hourKey = (ms) => Math.floor(ms / 36e5);
function tzOffsetMs(tz, instant) {
  if ("fixedMs" in tz) return tz.fixedMs;
  const key = `${tz.name}|${hourKey(instant)}`;
  const hit = offsetCache.get(key);
  if (hit !== void 0) return hit;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz.name,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(new Date(instant));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second")
  );
  const off = asUtc - Math.floor(instant / 1e3) * 1e3;
  offsetCache.set(key, off);
  return off;
}
const tzLabel = (tz) => "fixedMs" in tz ? tz.label : tz.name;
function formatLocal(tz, ms, withSeconds = false) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "fixedMs" in tz ? "UTC" : tz.name,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...withSeconds ? { second: "2-digit" } : {}
  }).formatToParts(new Date("fixedMs" in tz ? ms + tz.fixedMs : ms));
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "00";
  const hm = `${get("hour")}:${get("minute")}`;
  const time = withSeconds ? `${hm}:${get("second")}` : hm;
  return `${get("year")}-${get("month")}-${get("day")} ${time}`;
}
function makeBucketer(tz, bucketMs) {
  return (ts) => {
    const off = tzOffsetMs(tz, ts);
    return Math.floor((ts + off) / bucketMs) * bucketMs - off;
  };
}
function parseTime(s, tz) {
  const t = s.trim();
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d\d))?$/.exec(t);
  if (local) {
    const asUtc = Date.parse(`${local[1]}T${local[2]}:${local[3]}:${local[4] ?? "00"}Z`);
    if (Number.isNaN(asUtc)) return null;
    const guess = asUtc - tzOffsetMs(tz, asUtc);
    return asUtc - tzOffsetMs(tz, guess);
  }
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : ms;
}
const REVIEWER_TITLE_RE = /\bAO review task\b/i;
const REVIEW_HEAD_RE = /^\s*(ревью|review)(?![a-zа-яё])/i;
const POLITE_REVIEW_RE = /^\s*(сделай|сделать|выполни|do|perform|please)\s+(ревью|review)(?![a-zа-яё])/i;
const WORKER_HEAD_RE = /^\s*(?:задача|реализуй|исправь|implement|fix|task)(?![a-zа-яё])/i;
const ISSUE_RE = /\bissue\s*#?\d+/i;
function classifyRole(rel, promptHead, entrypoint) {
  if (rel.includes("subagents")) return { role: "subagent", roleSource: "path" };
  if ((rel[0] ?? "").endsWith("-orchestrator")) return { role: "orchestrator", roleSource: "path" };
  if (entrypoint === "agent-orchestrator") return { role: "background", roleSource: "entrypoint" };
  if (promptHead && (promptHead.includes("/reviewer/requests/") || REVIEWER_TITLE_RE.test(promptHead) || REVIEW_HEAD_RE.test(promptHead) || POLITE_REVIEW_RE.test(promptHead)))
    return { role: "reviewer", roleSource: "prompt" };
  if (promptHead && (WORKER_HEAD_RE.test(promptHead) || ISSUE_RE.test(promptHead)))
    return { role: "worker", roleSource: "prompt" };
  return { role: "session", roleSource: "default" };
}
const redact = (v) => typeof v === "string" && /^[\w.-]{1,24}$/.test(v) ? v : "<redacted>";
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => {
    const block = b;
    return block?.type === "text" && typeof block.text === "string" ? block.text : "";
  }).join("\n");
}
function errorKey(text, status) {
  const s = typeof status === "number" ? String(status) : typeof status === "string" && /^\d{3}$/.test(status) ? status : new RegExp(`^${API_ERROR}:\\s*(\\d{3})\\b`).exec(text)?.[1] ?? /^(\d{3})\b/.exec(text.trim())?.[1] ?? "n/a";
  const code = /"code"\s*:\s*"?(\d{3,6})"?/.exec(text)?.[1] ?? /\[(\d{4})\]\[/.exec(text)?.[1];
  return code ? `${s}:${code}` : s;
}
const usageOf = (u) => ({
  input_tokens: u?.input_tokens ?? 0,
  cache_read_input_tokens: u?.cache_read_input_tokens ?? 0,
  cache_creation_input_tokens: u?.cache_creation_input_tokens ?? 0,
  output_tokens: u?.output_tokens ?? 0
});
async function readEvents(file, o, skipSidechain) {
  const ev = {
    comps: [],
    attempts: [],
    errs: [],
    models: /* @__PURE__ */ new Set(),
    provider: null,
    promptHead: null,
    entrypoint: null,
    disorder: 0
  };
  let prevTs = Number.NaN;
  const rl = readline.createInterface({
    input: fs.createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity
  });
  try {
    for await (const line of rl) {
      if (!line.startsWith("{")) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(m.timestamp ?? "");
      if (!Number.isFinite(ts)) continue;
      if (o.asOfMs !== null && ts >= o.asOfMs) continue;
      if (m.type === "api-request-route") {
        ev.provider = { provider: redact(m.provider), credential: redact(m.credential) };
        continue;
      }
      if (ev.entrypoint === null && typeof m.entrypoint === "string") ev.entrypoint = m.entrypoint;
      if (ev.promptHead === null && isRealUserLine(m)) {
        const head = textOf(m.message?.content).slice(0, 240);
        if (head.trim() !== "" && !head.trimStart().startsWith("<")) ev.promptHead = head;
      }
      const model = m.message?.model ?? m.params?.model;
      const offModel = o.modelPrefix !== void 0 && model !== void 0 && !model.startsWith(o.modelPrefix);
      const mirrored = m.isSidechain === true && skipSidechain;
      let carrier = true;
      if (m.type === "api-request") {
        if (!mirrored && ts >= o.fromMs - o.lookbackMs && !offModel && typeof m.id === "string" && typeof m.requestDigest === "string")
          ev.attempts.push({ ts, id: m.id, digest: m.requestDigest, model: m.params?.model });
      } else if (m.type === "assistant" && m.message?.usage && m.message.model === "<synthetic>") {
        const text = textOf(m.message.content);
        if (!mirrored && text.startsWith(API_ERROR) && ts >= o.fromMs)
          ev.errs.push({ ts, kind: "terminal", key: errorKey(text, m.apiErrorStatus) });
      } else if (m.type === "assistant" && m.message?.usage && typeof m.message.model === "string") {
        if (ts >= o.fromMs && !offModel && !mirrored) {
          ev.models.add(m.message.model);
          ev.comps.push({
            ts,
            m,
            ref: m.requestRef,
            usage: usageOf(m.message.usage)
          });
        }
      } else if (m.type === "system" && m.subtype === "api_error") {
        if (!mirrored && ts >= o.fromMs)
          ev.errs.push({
            ts,
            kind: "retry",
            key: errorKey(String(m.error?.message ?? ""), m.error?.status)
          });
      } else {
        carrier = false;
      }
      if (carrier && !mirrored) {
        if (Number.isFinite(prevTs) && ts < prevTs) ev.disorder += 1;
        prevTs = ts;
      }
    }
  } catch {
    return null;
  }
  return ev;
}
const newAcc = () => ({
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
  latency: []
});
function analyzeEvents(ev, meta, o) {
  if (ev.comps.length === 0 && ev.attempts.length === 0 && ev.errs.length === 0) return null;
  const acc = /* @__PURE__ */ new Map();
  const accAt = (ts) => {
    const b = o.bucketOf(ts);
    let a = acc.get(b);
    if (!a) {
      a = newAcc();
      acc.set(b, a);
    }
    return a;
  };
  const inWindow = (ts) => ts >= o.fromMs && ts < o.toMs;
  const comps = [...ev.comps].sort((a, b) => a.ts - b.ts);
  const seen = createRequestLedger();
  const byKey = /* @__PURE__ */ new Map();
  const reqs = [];
  for (const c of comps) {
    const before = seen.keys;
    seen.bill(c.m, 0, false);
    const mid = c.m.message?.id ?? c.m.messageId;
    let r;
    if (seen.keys !== before + 1)
      r = byKey.get(String(c.m.requestId ?? "")) ?? (mid !== void 0 ? byKey.get(mid) : void 0);
    if (!r) {
      r = { lastTs: c.ts, usage: c.usage, ref: c.ref };
      reqs.push(r);
      byKey.set(String(billedRequestKey(c.m) ?? `#anon-${reqs.length}`), r);
      if (c.m.requestId !== void 0 && mid !== void 0) byKey.set(mid, r);
    }
    r.lastTs = c.ts;
    r.usage = c.usage;
    if (c.ref !== void 0) r.ref = c.ref;
  }
  const attempts = [...ev.attempts].sort((a, b) => a.ts - b.ts);
  const attById = /* @__PURE__ */ new Map();
  const byDigest = /* @__PURE__ */ new Map();
  for (const a of attempts) {
    if (attById.has(a.id)) continue;
    attById.set(a.id, a);
    const list = byDigest.get(a.digest);
    if (list) list.push(a);
    else byDigest.set(a.digest, [a]);
  }
  const dupAttemptLines = attempts.length - attById.size;
  const doneLastTs = /* @__PURE__ */ new Map();
  const successful = /* @__PURE__ */ new Set();
  let unlinkedCalls = 0;
  for (const r of reqs) {
    const a = r.ref !== void 0 ? attById.get(r.ref) : void 0;
    if (a) {
      successful.add(a.id);
      if (!doneLastTs.has(a.digest)) doneLastTs.set(a.digest, r.lastTs);
    }
    if (!inWindow(r.lastTs)) continue;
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
  const ordered = [...attById.values()];
  const explained = {
    terminal: /* @__PURE__ */ new Set(),
    retry: /* @__PURE__ */ new Set()
  };
  const errByDigest = /* @__PURE__ */ new Map();
  let unlinkedErrors = 0;
  for (const e of [...ev.errs].sort((x, y) => x.ts - y.ts)) {
    let linked = false;
    for (let j = ordered.length - 1; j >= 0; j -= 1) {
      const a = ordered[j];
      if (a.ts > e.ts) continue;
      const done = doneLastTs.get(a.digest);
      if (successful.has(a.id) || done !== void 0 && done <= e.ts || explained[e.kind].has(a.id))
        continue;
      explained[e.kind].add(a.id);
      const g = errByDigest.get(a.digest);
      errByDigest.set(a.digest, {
        key: e.key,
        terminal: (g?.terminal ?? 0) + (e.kind === "terminal" ? 1 : 0)
      });
      linked = true;
      break;
    }
    if (!linked) unlinkedErrors += 1;
    if (inWindow(e.ts)) {
      const b = accAt(e.ts);
      if (e.kind === "terminal") b.errors += 1;
      else b.retryEvents += 1;
      b.errorsByKey[e.key] = (b.errorsByKey[e.key] ?? 0) + 1;
    }
  }
  const failed = [];
  const pending = [];
  for (const [digest, list] of byDigest) {
    const win = list.filter((a) => inWindow(a.ts));
    if (win.length === 0) continue;
    const done = doneLastTs.get(digest);
    const g = errByDigest.get(digest);
    const isFailed = done === void 0 && (g?.terminal ?? 0) > 0;
    const isLinked = done !== void 0 && inWindow(done);
    accAt(win[0].ts).digests += 1;
    for (const a of win) {
      const b = accAt(a.ts);
      if (isLinked) b.linkedAttempts += 1;
      else if (done !== void 0) b.lateAttempts += 1;
      else if (isFailed) b.failedAttempts += 1;
      else b.pendingAttempts += 1;
    }
    if (done !== void 0) continue;
    (isFailed ? failed : pending).push({
      digest,
      attempts: list.length,
      windowAttempts: win.length,
      firstTs: list[0].ts,
      lastTs: list[list.length - 1].ts,
      key: g?.key ?? null,
      failed: isFailed
    });
    for (const a of win) if (a.model !== void 0) ev.models.add(a.model);
    if (isFailed) accAt(win[0].ts).failedDigests += 1;
    else accAt(win[0].ts).pendingDigests += 1;
  }
  const subIdx = meta.rel.lastIndexOf("subagents");
  const role = classifyRole(meta.rel, ev.promptHead, ev.entrypoint);
  return {
    project: meta.rel[0] ?? "",
    sessionId: meta.isSub ? meta.rel[subIdx - 1] ?? meta.base : meta.base,
    agent: meta.isSub ? meta.base : void 0,
    role: role.role,
    roleSource: role.roleSource,
    models: [...ev.models].sort((a, b) => a.localeCompare(b)),
    provider: ev.provider,
    acc,
    failed,
    pending,
    gaps: { unlinkedCalls, dupAttemptLines, unlinkedErrors, disorder: ev.disorder }
  };
}
async function scanFile(file, o, sessionsWithSubagents) {
  const rel = path.relative(o.root, file).split(path.sep);
  const base = path.basename(file, ".jsonl");
  const isSub = rel.includes("subagents");
  const skipSidechain = !isSub && sessionsWithSubagents.has(base);
  const ev = await readEvents(file, o, skipSidechain);
  return ev ? analyzeEvents(ev, { rel, base, isSub }, o) : null;
}
async function scanWindow(o) {
  let dirs;
  if (o.projectDir) {
    dirs = [o.projectDir];
  } else {
    const es = await fs.promises.readdir(o.root, { withFileTypes: true });
    dirs = es.filter((e) => e.isDirectory()).map((e) => path.join(o.root, e.name));
  }
  const groups = await mapWithConcurrency(dirs, 8, async (dir) => ({
    dir,
    files: await listSessionFiles(dir)
  }));
  const jobs = [];
  for (const g of groups) {
    if (!g) continue;
    const subs = new Set(
      g.files.subagentFiles.map((f) => path.relative(g.dir, f).split(path.sep)[0])
    );
    for (const f of g.files.sessionFiles) jobs.push({ file: f, subs });
    for (const f of g.files.subagentFiles) jobs.push({ file: f, subs: /* @__PURE__ */ new Set() });
  }
  const since = o.fromMs - o.lookbackMs;
  const scanned = await mapWithConcurrency(jobs, 8, async (j) => {
    const st = await fs.promises.stat(j.file);
    if (st.mtimeMs < since) return null;
    return scanFile(j.file, o, j.subs);
  });
  const rows = scanned.filter((r) => r !== null).sort(
    (x, y) => x.project.localeCompare(y.project) || x.sessionId.localeCompare(y.sessionId) || (x.agent ?? "").localeCompare(y.agent ?? "")
  );
  return { rows, listed: jobs.length };
}
const merge = (a, b) => {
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
    latency: [...a.latency, ...b.latency]
  };
};
const mergeAll = (accs) => accs.reduce((acc, a) => merge(acc, a), newAcc());
function toStat(a) {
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
      cache_creation_input_tokens: a.cacheCreation
    }),
    uncachedPlusOutput: a.input + a.output,
    errors: a.errors,
    retryEvents: a.retryEvents,
    errorsByKey: { ...a.errorsByKey },
    latency: p ? {
      p50: Math.round(p.p50),
      p95: Math.round(p.p95),
      max: a.latency.reduce((x, y) => Math.max(x, y), 0)
    } : null
  };
}
const EMPTY_STAT = toStat(newAcc());
const rowStat = (r) => toStat(mergeAll([...r.acc.values()]));
const rowsStat = (rows) => toStat(mergeAll(rows.flatMap((r) => [...r.acc.values()])));
function bucketStarts(o) {
  const out = [];
  for (let s = o.bucketOf(o.fromMs); s < o.toMs; s += o.bucketMs) out.push(s);
  return out;
}
const pctChange = (a, b) => a > 0 ? Math.round((b - a) / a * 1e3) / 10 : null;
function detectEvents(rows, o, e) {
  const events = [];
  const cutoff = o.asOfMs ?? e.nowMs;
  const name = (r) => {
    const who = r.agent ? `${r.sessionId}/${r.agent}` : r.sessionId;
    return `${who} (${r.role})`;
  };
  const failed = rows.flatMap((r) => r.failed.filter((f) => f.attempts >= e.failAttempts).map((f) => ({ r, f }))).sort((x, y) => y.f.attempts - x.f.attempts).slice(0, MAX_EVENTS);
  for (const { r, f } of failed) {
    events.push({
      type: "failed_digest",
      subject: `${name(r)} digest ${short(f.digest, 12)}`,
      reason: `${f.attempts} attempts, ${f.key ?? "error status unknown"}, no completed output as of the cutoff`,
      durationMs: f.lastTs - f.firstTs,
      top: []
    });
  }
  for (const r of rows) {
    const stale = r.pending.filter((p) => cutoff - p.firstTs >= e.staleMinutes * 6e4);
    if (stale.length === 0) continue;
    const first = Math.min(...stale.map((p) => p.firstTs));
    events.push({
      type: "stale_attempt",
      subject: name(r),
      reason: `${stale.reduce((s, p) => s + p.windowAttempts, 0)} attempt(s) of ${stale.length} logical request(s) with neither completion nor error for ≥ ${e.staleMinutes}m — in flight, lost, or cut off by --as-of`,
      durationMs: cutoff - first,
      top: []
    });
  }
  const accOf = (start, holders) => {
    const accs = holders.map((r) => r.acc.get(start)).filter((a) => a !== void 0);
    return accs.length === 0 ? null : mergeAll(accs);
  };
  const rateOf = (start, acc) => {
    const span = Math.min(start + o.bucketMs, o.toMs) - Math.max(start, o.fromMs);
    return span > 0 ? toStat(acc).inputSide / (span / 6e4) : 0;
  };
  const active = bucketStarts(o).map((s) => {
    const holders = rows.filter((r) => r.acc.get(s) !== void 0);
    const acc = accOf(s, holders);
    return acc && acc.completed > 0 ? { start: s, acc, holders, rate: rateOf(s, acc) } : null;
  }).filter((x) => x !== null);
  for (const cur of active) {
    const others = active.filter((x) => x !== cur).map((x) => x.rate).sort((x, y) => x - y);
    const baseline = others.length ? others[Math.floor(others.length / 2)] : 0;
    if (baseline <= 0 || cur.rate <= baseline * e.rateMult) continue;
    const top = cur.holders.map((r) => ({
      session: short(r.agent ?? r.sessionId, 12),
      role: r.role,
      value: toStat(r.acc.get(cur.start)).inputSide
    })).sort((x, y) => y.value - x.value).slice(0, 3);
    events.push({
      type: "abnormal_rate",
      subject: `bucket ${formatLocal(o.tz, cur.start)}`,
      reason: `input incl. cache ${mtok(cur.rate)}/min vs median ${mtok(baseline)}/min of the window's other buckets (×${(cur.rate / baseline).toFixed(1)}), ${cur.acc.completed} calls`,
      durationMs: o.bucketMs,
      top
    });
  }
  const unlinked = rows.reduce((s, r) => s + r.gaps.unlinkedCalls, 0);
  if (unlinked > 0) {
    events.push({
      type: "carrier_gap",
      subject: `${rows.filter((r) => r.gaps.unlinkedCalls > 0).length} transcript(s)`,
      reason: `${unlinked} completed call(s) carry no api-request link — attempts and retries are unknown for them`,
      durationMs: null,
      top: []
    });
  }
  const disordered = rows.filter((r) => r.gaps.disorder > 0);
  if (disordered.length > 0) {
    events.push({
      type: "ingestion_disorder",
      subject: `${disordered.length} transcript(s), ${disordered.reduce((s, r) => s + r.gaps.disorder, 0)} line(s)`,
      reason: "carrier lines out of timestamp order — accounting sorts them by timestamp before the ledger sees them",
      durationMs: null,
      top: []
    });
  }
  return events;
}
const windowInfo = (o) => ({
  from: new Date(o.fromMs).toISOString(),
  to: new Date(o.toMs).toISOString(),
  fromLocal: formatLocal(o.tz, o.fromMs, true),
  toLocal: formatLocal(o.tz, o.toMs, true),
  minutes: Math.round((o.toMs - o.fromMs) / 6e4 * 100) / 100
});
async function buildReport(o) {
  const { rows, listed } = await scanWindow(o);
  const bucketStat = (start, acc) => ({
    ...toStat(acc),
    start: new Date(start).toISOString(),
    local: formatLocal(o.tz, start),
    partial: start < o.fromMs || start + o.bucketMs > o.toMs
  });
  const accAt = (r, s) => r.acc.get(s);
  const starts = bucketStarts(o);
  const buckets = starts.map(
    (s) => bucketStat(s, mergeAll(rows.map((r) => accAt(r, s)).filter((a) => a !== void 0)))
  );
  const sessions = rows.map((r) => ({
    project: r.project,
    sessionId: r.sessionId,
    agent: r.agent,
    role: r.role,
    roleSource: r.roleSource,
    models: r.models,
    provider: r.provider,
    totals: rowStat(r),
    buckets: [...r.acc].sort((x, y) => x[0] - y[0]).map(([s, a]) => bucketStat(s, a))
  })).sort(
    (x, y) => y.totals.inputSide - x.totals.inputSide || x.project.localeCompare(y.project) || x.sessionId.localeCompare(y.sessionId)
  );
  return {
    window: {
      ...windowInfo(o),
      tz: tzLabel(o.tz),
      bucketMinutes: o.bucketMs / 6e4,
      asOf: o.asOfMs === null ? null : new Date(o.asOfMs).toISOString(),
      asOfLocal: o.asOfMs === null ? null : formatLocal(o.tz, o.asOfMs, true)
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
      disorderedFiles: rows.filter((r) => r.gaps.disorder > 0).length
    }
  };
}
async function compareWindows(o) {
  const bucketOf = makeBucketer(o.tz, o.bucketMs);
  const scan = async (fromMs, toMs, asOfMs = o.asOfMs) => {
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
      modelPrefix: o.modelPrefix
    });
    return { rows: s.rows, totals: rowsStat(s.rows) };
  };
  const [a, b] = await Promise.all([scan(o.aFromMs, o.aToMs), scan(o.bFromMs, o.bToMs)]);
  const afterMs = o.asOfMs !== null && o.asOfMs - o.bToMs >= 1e3 ? o.asOfMs : null;
  const after = afterMs === null ? null : await scan(o.bToMs, afterMs);
  const keyOf = (r) => `${r.project}|${r.sessionId}|${r.agent ?? ""}`;
  const joined = /* @__PURE__ */ new Map();
  for (const r of a.rows) joined.set(keyOf(r), { row: r, a: rowStat(r) });
  for (const r of b.rows) {
    const e = joined.get(keyOf(r));
    if (e) e.b = rowStat(r);
    else joined.set(keyOf(r), { row: r, b: rowStat(r) });
  }
  const sessions = [...joined.values()].map((e) => ({
    project: e.row.project,
    sessionId: e.row.sessionId,
    agent: e.row.agent,
    role: e.row.role,
    a: e.a ?? EMPTY_STAT,
    b: e.b ?? EMPTY_STAT
  })).sort(
    (x, y) => y.a.inputSide + y.b.inputSide - (x.a.inputSide + x.b.inputSide) || x.project.localeCompare(y.project) || x.sessionId.localeCompare(y.sessionId)
  );
  const ev = {
    nowMs: o.nowMs,
    staleMinutes: o.staleMinutes,
    rateMult: o.rateMult,
    failAttempts: o.failAttempts
  };
  const scope = (fromMs, toMs) => ({ ...o, fromMs, toMs, bucketOf });
  const afterEvents = ["failed_digest", "stale_attempt", "abnormal_rate"];
  const seenEvents = /* @__PURE__ */ new Set();
  const events = [
    ...detectEvents(b.rows, scope(o.bFromMs, o.bToMs), ev),
    ...after ? detectEvents(after.rows, scope(o.bToMs, afterMs), ev).filter(
      (e) => afterEvents.includes(e.type)
    ) : []
  ].filter((e) => {
    const key = `${e.type}|${e.subject}|${e.reason}`;
    if (seenEvents.has(key)) return false;
    seenEvents.add(key);
    return true;
  });
  let provider = null;
  const labels = [...PROVIDER_LABELS];
  if (o.samplesText !== null) {
    const { samples, errors } = parseSamplesText(o.samplesText, o.samplesMtime);
    labels.push(...errors, ...sampleEvents(samples, o.asOfMs ?? o.nowMs, o.staleMinutes));
    let recon = null;
    const s = [...samples].reverse().find((x) => x.usage?.window.start && x.usage?.window.end);
    if (s?.usage) {
      const fromMs = Date.parse(s.usage.window.start);
      const toMs = Date.parse(s.usage.window.end);
      const local = await scan(fromMs, toMs, s.sampledAtMs ?? o.asOfMs);
      recon = reconcile(s, {
        attempts: local.totals.attempts,
        failedAttempts: local.totals.failedAttempts,
        pendingAttempts: local.totals.pendingAttempts,
        completed: local.totals.completed
      });
      if (!recon)
        labels.push("provider usage states no window — the ledger was not aligned with it");
    }
    provider = { samples, deltas: sampleDeltas(samples), recon };
  }
  return {
    tz: tzLabel(o.tz),
    asOf: o.asOfMs === null ? null : new Date(o.asOfMs).toISOString(),
    asOfLocal: o.asOfMs === null ? null : formatLocal(o.tz, o.asOfMs, true),
    a: { ...windowInfo({ fromMs: o.aFromMs, toMs: o.aToMs, tz: o.tz }), totals: a.totals },
    b: { ...windowInfo({ fromMs: o.bFromMs, toMs: o.bToMs, tz: o.tz }), totals: b.totals },
    after: after && afterMs !== null ? { ...windowInfo({ fromMs: o.bToMs, toMs: afterMs, tz: o.tz }), totals: after.totals } : null,
    delta: {
      completedPct: pctChange(a.totals.completed, b.totals.completed),
      inputSidePct: pctChange(a.totals.inputSide, b.totals.inputSide),
      uncachedPlusOutputPct: pctChange(a.totals.uncachedPlusOutput, b.totals.uncachedPlusOutput)
    },
    sessions,
    provider,
    events,
    labels
  };
}
const mtok = (n) => `${(n / 1e6).toFixed(3)}M`;
const pct = (n) => n === null ? "—" : `${n > 0 ? "+" : ""}${n}%`;
const n01 = (n) => Number.isInteger(n) ? String(n) : n.toFixed(2);
function durText(ms) {
  const s = Math.round(ms / 1e3);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
const errorsText = (s) => Object.entries(s.errorsByKey).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k}×${n}`).join(" ");
function eventLines(events) {
  const L = [];
  for (const e of events) {
    const duration = e.durationMs !== null ? ` (duration ${durText(e.durationMs)})` : "";
    L.push(`${pad(e.type, 18)} ${e.subject} — ${e.reason}${duration}`);
    if (e.top.length > 0) {
      const top = e.top.map((t) => `${t.session} ${t.role} ${mtok(t.value)}`).join(" · ");
      L.push(`${pad("", 18)} top: ${top}`);
    }
  }
  return L;
}
function formatReport(r, top = 20) {
  const w = r.window;
  const L = [
    `quota-monitor buckets  ${w.fromLocal} → ${w.toLocal} (${w.tz}) · ${n01(w.minutes)} min · bucket ${n01(w.bucketMinutes)}m · as-of ${w.asOfLocal ?? "none"}`,
    `transcripts: ${r.files.active} active of ${r.files.listed} listed`,
    "",
    `${pad("BUCKET (" + w.tz + ")", 20)}${padL("DONE", 6)}${padL("ATTEM", 6)}${padL("RETRY", 6)}${padL("FAIL", 6)}${padL("PEND", 6)}${padL("INCL.CACHE", 12)}${padL("CACHE-READ", 12)}${padL("CACHE-CR", 11)}${padL("UNC-IN", 11)}${padL("OUTPUT", 11)}${padL("ERR", 5)}`
  ];
  const bucketRow = (label, s) => `${pad(label, 20)}${padL(n01(s.completed), 6)}${padL(n01(s.attempts), 6)}${padL(n01(s.retries), 6)}${padL(n01(s.failedAttempts), 6)}${padL(n01(s.pendingAttempts), 6)}${padL(mtok(s.inputSide), 12)}${padL(mtok(s.cacheRead), 12)}${padL(mtok(s.cacheCreation), 11)}${padL(mtok(s.input), 11)}${padL(mtok(s.output), 11)}${padL(n01(s.errors), 5)}`;
  for (const b of r.buckets) L.push(bucketRow(`${b.local.slice(11)}${b.partial ? " ~" : ""}`, b));
  L.push(bucketRow("TOTAL", r.totals));
  L.push(
    "(~ = bucket cut by the window edge · ATTEM = attempts by request time · RETRY = repeated request digest · FAIL = attempts that ended in a request error · PEND = attempts with neither completion nor error · ERR = terminal request errors)"
  );
  if (Object.keys(r.totals.errorsByKey).length > 0)
    L.push(`errors by status:providerCode: ${errorsText(r.totals)}`);
  if (r.totals.latency)
    L.push(
      `latency attempt → final line: p50 ${durText(r.totals.latency.p50)} · p95 ${durText(r.totals.latency.p95)} · max ${durText(r.totals.latency.max)}`
    );
  L.push(
    "",
    `per session / role — top ${top} of ${r.sessions.length} by input incl. cache (full native session ids: --json)`
  );
  L.push(
    `${pad("SESSION", 14)}${pad("ROLE", 13)}${pad("SOURCE", 13)}${padL("DONE", 6)}${padL("ATTEM", 6)}${padL("RETRY", 6)}${padL("FAIL", 6)}${padL("INCL.CACHE", 12)}${padL("ERR", 5)}  ${pad("MODELS", 20)}PROVIDER`
  );
  for (const s of r.sessions.slice(0, top)) {
    const t = s.totals;
    const provider = s.provider ? `${s.provider.provider}/${s.provider.credential}` : "not observed";
    L.push(
      `${pad(short(s.agent ?? s.sessionId, 12), 14)}${pad(s.role, 13)}${pad(s.roleSource, 13)}${padL(n01(t.completed), 6)}${padL(n01(t.attempts), 6)}${padL(n01(t.retries), 6)}${padL(n01(t.failedAttempts), 6)}${padL(mtok(t.inputSide), 12)}${padL(n01(t.errors), 5)}  ${pad(short(s.models.join(","), 18), 20)}${provider}`
    );
  }
  const gaps = [
    r.gaps.unlinkedCalls > 0 ? `${r.gaps.unlinkedCalls} completed call(s) without api-request link — attempts/retries unknown (older transcript format?)` : null,
    r.gaps.dupAttemptLines > 0 ? `${r.gaps.dupAttemptLines} re-logged api-request line(s) collapsed into their attempt` : null,
    r.gaps.unlinkedErrors > 0 ? `${r.gaps.unlinkedErrors} request-error line(s) not linked to any attempt` : null,
    r.gaps.disorderedFiles > 0 ? `${r.gaps.disorderedFiles} transcript(s) with carrier lines out of timestamp order (sorted before accounting)` : null,
    r.totals.pendingAttempts > 0 ? `${r.totals.pendingAttempts} pending attempt(s) — outcome not yet observable in the transcripts` : null,
    r.totals.lateAttempts > 0 ? `${r.totals.lateAttempts} attempt(s) of requests still unfinished at the window edge that finished later` : null
  ].filter((x) => x !== null);
  L.push("", "gaps:");
  if (gaps.length === 0) L.push("  none");
  for (const g of gaps) L.push(`  ${g}`);
  L.push("", `events (${r.events.length}):`);
  if (r.events.length === 0) L.push("  none");
  for (const e of eventLines(r.events)) L.push(`  ${e}`);
  return L;
}
function formatCompare(c, top = 20) {
  const A = c.a.totals;
  const B = c.b.totals;
  const L = [
    `quota-monitor compare  A: ${c.a.fromLocal} → ${c.a.toLocal}   B: ${c.b.fromLocal} → ${c.b.toLocal}   (${n01(c.a.minutes)} min each, ${c.tz}) · as-of ${c.asOfLocal ?? "none"}`,
    "",
    `${pad("METRIC", 40)}${padL("A", 14)}${padL("B", 14)}   A→B`
  ];
  const row = (label, a, b, fmt, d = null) => {
    L.push(`${pad(label, 40)}${padL(fmt(a), 14)}${padL(fmt(b), 14)}   ${pct(d)}`);
  };
  const count = (n) => String(n);
  const pair = (label, a, b) => {
    const cells = [a, b].map(([n, d]) => padL(`${n}/${d}`, 14)).join("");
    return `${pad(label, 40)}${cells}   —`;
  };
  row("completed distinct calls", A.completed, B.completed, count, c.delta.completedPct);
  row("attempts (request time in window)", A.attempts, B.attempts, count);
  row("  retries (repeated request digest)", A.retries, B.retries, count);
  row("  of calls finished in the window", A.linkedAttempts, B.linkedAttempts, count);
  row("  of calls finished after the window", A.lateAttempts, B.lateAttempts, count);
  L.push(
    pair(
      "  failed: attempts / logical requests",
      [A.failedAttempts, A.failedDigests],
      [B.failedAttempts, B.failedDigests]
    )
  );
  L.push(
    pair(
      "  pending: attempts / logical requests",
      [A.pendingAttempts, A.pendingDigests],
      [B.pendingAttempts, B.pendingDigests]
    )
  );
  row("calls without api-request link", A.completed - A.linked, B.completed - B.linked, count);
  row("cache read", A.cacheRead, B.cacheRead, mtok);
  row("cache creation", A.cacheCreation, B.cacheCreation, mtok);
  row("uncached input", A.input, B.input, mtok);
  row("output", A.output, B.output, mtok);
  row("input incl. cache", A.inputSide, B.inputSide, mtok, c.delta.inputSidePct);
  row(
    "uncached input + output",
    A.uncachedPlusOutput,
    B.uncachedPlusOutput,
    mtok,
    c.delta.uncachedPlusOutputPct
  );
  row("terminal request errors", A.errors, B.errors, count);
  L.push(
    `${pad("  by status:providerCode", 40)}${padL(errorsText(A) || "—", 14)}${padL(errorsText(B) || "—", 14)}`
  );
  const latency = (s) => s.latency ? `${durText(s.latency.p50)} / ${durText(s.latency.p95)}` : "—";
  L.push(
    `${pad("latency attempt → final line p50 / p95", 40)}${padL(latency(A), 14)}${padL(latency(B), 14)}`
  );
  if (c.after) {
    const t = c.after.totals;
    L.push(
      `after B until as-of (${n01(c.after.minutes)} min): ${count(t.completed)} completed · ${count(t.attempts)} attempts (${count(t.retries)} retries) · failed ${count(t.failedAttempts)} attempts / ${count(t.failedDigests)} logical requests · pending ${count(t.pendingAttempts)}`
    );
  }
  L.push("", `per session / role — top ${top} of ${c.sessions.length} (DONE / INCL.CACHE, A → B)`);
  for (const s of c.sessions.slice(0, top)) {
    L.push(
      `${pad(short(s.agent ?? s.sessionId, 12), 14)}${pad(s.role, 13)}${padL(String(s.a.completed), 5)} ${padL(mtok(s.a.inputSide), 11)}  →  ${padL(String(s.b.completed), 5)} ${padL(mtok(s.b.inputSide), 11)}   ${short(s.project, 40)}`
    );
  }
  if (c.provider) {
    L.push(
      "",
      "provider — a separate source, as reported (never per-session charges, never spread over buckets):"
    );
    L.push(...formatSamples(c.provider.samples).map((x) => `  ${x}`));
    for (const d of c.provider.deltas) {
      const text = deltaText(d);
      L.push(`  Δ ${d.from ?? "unknown"} → ${d.to ?? "unknown"}: ${text}`);
    }
    const r = c.provider.recon;
    if (r) {
      const tokens = r.providerTokens === null ? "unknown" : mtok(r.providerTokens);
      L.push(
        `  usage ${r.window?.start ?? "unknown"} → ${r.window?.end ?? "unknown"} as reported: ${r.providerCalls ?? "unknown"} calls / ${tokens} tokens`
      );
      const unattributed = r.unattributedCalls === null ? "unknown" : String(r.unattributedCalls);
      L.push(
        `  local ledger over that window: ${r.localAttempts} attempts = ${r.localLinkedAttempts} behind ${r.localCompleted} finished calls + ${r.localFailedAttempts} failed + ${r.localPendingAttempts} pending · unattributed: ${unattributed} calls`
      );
    }
  }
  for (const label of c.labels) L.push(`  · ${label}`);
  L.push("", `events (${c.events.length}):`);
  if (c.events.length === 0) L.push("  none");
  for (const e of eventLines(c.events)) L.push(`  ${e}`);
  return L;
}
function deltaText(d) {
  if (d.reset) return "RESET — new provider window, delta unavailable";
  if (d.deltaPct === null) return "not measurable (missing quota percentage or capture time)";
  const sign = d.deltaPct > 0 ? "+" : "";
  return `${sign}${d.deltaPct} pts in ${n01(d.minutes ?? 0)} min (${n01(d.pctPerMin ?? 0)} pts/min, measured)`;
}
const usageText = (s) => {
  if (s.error) return `ERROR — ${s.error}`;
  if (!s.usage) return "not in sample";
  const tokens = s.usage.totalTokens ?? (s.usage.inputTokens !== null && s.usage.outputTokens !== null ? s.usage.inputTokens + s.usage.outputTokens : null);
  const w = s.usage.window;
  const window = w.start && w.end ? ` (${w.start} → ${w.end})` : " (window unknown)";
  return `${s.usage.calls ?? "?"} calls / ${tokens === null ? "?" : mtok(tokens)} tokens${window}`;
};
function formatSamples(samples) {
  const L = [
    `${pad("SAMPLED AT", 26)}${padL("QUOTA", 8)}  ${pad("RESET", 27)}${pad("PLAN", 12)}${pad("TARIFF", 10)}USAGE`
  ];
  for (const s of samples) {
    const quota = s.quotaPct === null ? "unknown" : `${s.quotaPct}%`;
    L.push(
      `${pad(s.sampledAt ?? "unknown", 26)}${padL(quota, 8)}  ${pad(s.resetAt ?? "unknown", 27)}${pad(s.plan, 12)}${pad(s.tariffVersion, 10)}${usageText(s)}`
    );
  }
  return L;
}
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
const COMMANDS = /* @__PURE__ */ new Set(["buckets", "compare", "provider"]);
const STRING_FLAGS = {
  "--from": "from",
  "--to": "to",
  "--a-from": "aFrom",
  "--a-to": "aTo",
  "--b-from": "bFrom",
  "--b-to": "bTo",
  "--as-of": "asOf",
  "--samples": "samples",
  "--tz": "tz",
  "--root": "root",
  "--project": "project",
  "--model": "model"
};
const NUM_FLAGS = {
  "--minutes": ["minutes", 0.01],
  "--bucket-minutes": ["bucketMinutes", 1],
  "--stale-minutes": ["staleMinutes", 0],
  "--rate-mult": ["rateMult", 0.01],
  "--fail-attempts": ["failAttempts", 1],
  "--top": ["top", 1]
};
function parseQuotaMonitorArgs(argv) {
  const o = {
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
    json: false
  };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    const { value, next } = takeFlagValue(argv, i);
    if (!a.startsWith("--")) {
      if (o.command === null && COMMANDS.has(a)) o.command = a;
      else o.error ??= `unexpected argument: '${a}' (see --help)`;
      i += 1;
    } else if (a === "--json") {
      o.json = true;
      i += 1;
    } else if (a in STRING_FLAGS) {
      if (value === "") o.error ??= `${a} expects a value`;
      else o[STRING_FLAGS[a]] = value;
      i = next;
    } else {
      const n = Number(value);
      const spec = NUM_FLAGS[a];
      if (!spec) o.error ??= `unknown flag: '${a}' (see --help)`;
      else if (value === "" || !Number.isFinite(n) || n < spec[1])
        o.error ??= `${a} expects a number >= ${spec[1]}, got '${value || "(missing)"}'`;
      else o[spec[0]] = n;
      i = next;
    }
  }
  return o;
}
async function run(args, deps = {}) {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  const nowMs = deps.nowMs ?? Date.now();
  const fail = (msg) => {
    err(msg);
    return 1;
  };
  if (args.error) return fail(args.error);
  const tz = parseTz(args.tz);
  if (!tz) return fail(`unknown time zone: '${args.tz ?? ""}' (IANA name or +HH:MM)`);
  let samplesText = null;
  let samplesMtime = null;
  if (args.samples !== null) {
    try {
      samplesText = fs.readFileSync(args.samples, "utf8");
      samplesMtime = new Date(fs.statSync(args.samples).mtimeMs).toISOString();
    } catch (e) {
      return fail(`cannot read --samples ${args.samples}: ${String(e)}`);
    }
  }
  if (args.command === "provider") {
    if (samplesText === null) return fail("provider requires --samples FILE");
    const { samples, errors } = parseSamplesText(samplesText, samplesMtime);
    if (args.json) {
      out(
        JSON.stringify(
          {
            samples,
            deltas: sampleDeltas(samples),
            events: [...errors, ...sampleEvents(samples, nowMs, args.staleMinutes)],
            labels: PROVIDER_LABELS
          },
          null,
          2
        )
      );
    } else {
      out(
        [
          ...formatSamples(samples),
          "",
          ...sampleEvents(samples, nowMs, args.staleMinutes),
          ...PROVIDER_LABELS.map((l) => `· ${l}`)
        ].join("\n")
      );
    }
    return 0;
  }
  if (args.command !== "buckets" && args.command !== "compare")
    return fail("expected a command: buckets | compare | provider (see --help)");
  const problems = [];
  const time = (s, flag) => {
    if (s === null) return null;
    const v = parseTime(s, tz);
    if (v === null) problems.push(`${flag}: cannot parse time '${s}'`);
    return v;
  };
  const asOfMs = time(args.asOf, "--as-of");
  if (asOfMs === null && args.asOf !== null) return fail(problems[0]);
  let projectDir;
  if (args.project !== null) {
    projectDir = args.root !== null ? path.resolve(args.root, args.project) : resolveProjectDir(args.project);
  }
  const base = {
    root: args.root ?? getProjectsBasePath(),
    projectDir,
    asOfMs,
    lookbackMs: LOOKBACK_MS,
    bucketMs: Math.round(args.bucketMinutes * 6e4),
    tz,
    modelPrefix: args.model ?? void 0,
    nowMs,
    staleMinutes: args.staleMinutes,
    rateMult: args.rateMult,
    failAttempts: args.failAttempts
  };
  if (args.command === "buckets") {
    let toMs = time(args.to, "--to");
    let fromMs = time(args.from, "--from");
    if (problems.length > 0) return fail(problems[0]);
    if (toMs === null && args.minutes !== null) toMs = nowMs;
    if (fromMs === null && args.minutes !== null && toMs !== null)
      fromMs = toMs - args.minutes * 6e4;
    if (toMs === null || fromMs === null)
      return fail("buckets needs --from and --to, or --to T --minutes N (see --help)");
    if (fromMs >= toMs) return fail("--from must be earlier than --to");
    const report = await buildReport({
      ...base,
      fromMs,
      toMs,
      bucketOf: makeBucketer(tz, base.bucketMs)
    });
    out(args.json ? JSON.stringify(report, null, 2) : formatReport(report, args.top).join("\n"));
    return 0;
  }
  let aTo = time(args.aTo, "--a-to");
  let bTo = time(args.bTo, "--b-to");
  let aFrom = time(args.aFrom, "--a-from");
  let bFrom = time(args.bFrom, "--b-from");
  if (problems.length > 0) return fail(problems[0]);
  if ((aTo === null || bTo === null) && args.minutes !== null && samplesText !== null) {
    const times = parseSamplesText(samplesText, samplesMtime).samples.map((s) => s.sampledAtMs).filter((x) => x !== null);
    if (times.length === 2) [aTo, bTo] = times;
    else
      return fail(
        "compare: --samples must hold exactly two time-known samples to anchor the windows (or pass --a-to/--b-to)"
      );
  }
  if (aTo !== null && bTo !== null && args.minutes !== null && aFrom === null && bFrom === null) {
    aFrom = aTo - args.minutes * 6e4;
    bFrom = bTo - args.minutes * 6e4;
  }
  if (aTo === null || bTo === null || aFrom === null || bFrom === null)
    return fail("compare needs --a-to T --b-to T --minutes N (or four explicit bounds)");
  if (Math.abs(aTo - aFrom - (bTo - bFrom)) > 1e3)
    return fail("compare windows must have the same length");
  const result = await compareWindows({
    ...base,
    aFromMs: aFrom,
    aToMs: aTo,
    bFromMs: bFrom,
    bToMs: bTo,
    samplesText,
    samplesMtime
  });
  out(args.json ? JSON.stringify(result, null, 2) : formatCompare(result, args.top).join("\n"));
  return 0;
}
async function main() {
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
export {
  LOOKBACK_MS,
  buildReport,
  classifyRole,
  compareWindows,
  errorKey,
  formatCompare,
  formatLocal,
  formatReport,
  formatSamples,
  makeBucketer,
  parseQuotaMonitorArgs,
  parseTime,
  parseTz,
  run,
  toStat,
  tzLabel,
  tzOffsetMs
};
