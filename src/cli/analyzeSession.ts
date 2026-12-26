/**
 * Session token audit CLI — where do billed tokens go, and what was wasted.
 *
 * Numbers only: exact per-turn/per-round usage from JSONL (input / cache_read /
 * cache_write / output), waste findings, slow-subagent table. No transcript.
 *
 * Usage:
 *   session-audit <path-to.jsonl> [flags]
 *   session-audit --project <encoded-dir-or-name> --last [flags]
 * Flags:
 *   --rounds N                rounds table length (default 20)
 *   --turn N                  deep-dive into turn N: verdict «цикл или длинный ход», findings, rounds
 *   --subagent-min-minutes N  slow-subagent threshold (default 5)
 *   --min-severity S          low | medium | high (default low = all)
 *   --breakdown               per-model token/cost breakdown
 *   --since / --until DATE    only activity within the range (YYYY-MM-DD or YYYYMMDD)
 *   --last [N]                no value: newest session of --project; N: last N calendar days
 *   --no-cost                 omit cost estimates
 *   --json                    machine-readable output
 */

import { ProjectScanner, SubagentResolver } from '@main/services/discovery';
import { isParsedTeammateRelayMessage, isParsedUserChunkMessage } from '@main/types';
import { deduplicateByRequestId, getTaskCalls, parseJsonlFile } from '@main/utils/jsonl';
import { encodePath, extractSessionId, getProjectsBasePath } from '@main/utils/pathDecoder';
import {
  assessLowGrowth,
  isQuietTick,
  isStalledRound,
  LOOP_MIN_STREAK,
  type LowGrowthEvidence,
  WAIT_LOOP_MIN_TICKS,
} from '@shared/constants/loopPolicy';
import { asText, bashStem, normalizeCallKey } from '@shared/utils/callKey';
import { priceForRound, roundCostUsd } from '@shared/utils/pricing';
import {
  estimateTokens,
  formatTokensCompact,
  formatTokensDetailed,
} from '@shared/utils/tokenFormatting';
import * as fs from 'fs';
import * as path from 'path';

import {
  inDateRange,
  isDirectRun,
  lastDaysSince,
  parseDayBound,
  takeFlagValue,
  wantsHelp,
} from './args';

import type { ParsedMessage, Process } from '@main/types';

// Pricing (#72) — see @shared/utils/pricing: the table and roundCostUsd are
// shared with the app's calculateMetrics so both surfaces price identically.
export { roundCostUsd };

export type BillingScheme = 'anthropic-style' | 'router-style' | 'no-cache' | 'mixed';

// anthropic-style billing has cache_write > 0 on rounds; routers typically report
// cache_read without any write counter — cw=0 with cr>0 is the router signature
export function detectBillingScheme(
  rounds: { cacheReadTokens: number; cacheCreationTokens: number }[]
): BillingScheme {
  let sawWrite = false;
  let sawRead = false;
  for (const r of rounds) {
    if (r.cacheCreationTokens > 0) sawWrite = true;
    else if (r.cacheReadTokens > 0) sawRead = true;
  }
  return billingFromFlags(sawWrite, sawRead);
}

export function billingFromFlags(sawWrite: boolean, sawRead: boolean): BillingScheme {
  if (sawWrite && sawRead) return 'mixed';
  if (sawWrite) return 'anthropic-style';
  if (sawRead) return 'router-style';
  return 'no-cache';
}

export const WASTE_THRESHOLDS = {
  oversizedOutputTokens: 8000,
  contextSpikeTokens: 30000,
  cacheDeadContextTokens: 20000,
  thinkingHeavyTokens: 8000,
  longTurnActiveMinutes: 45,
  loopStreakMin: LOOP_MIN_STREAK, // from @shared/constants/loopPolicy — shared with the panel and the bell's default cycleThreshold (#96)
  waitLoopTicks: WAIT_LOOP_MIN_TICKS, // from @shared/constants/loopPolicy — shared with the renderer
} as const;

// gaps between a turn's rounds longer than this are idle, not work
// ponytail: calibration knob — tune after live runs
export const TURN_IDLE_GAP_CAP_MINUTES = 10;

// wait-loop tick thresholds live in @shared/constants/loopPolicy — the
// renderer's Visible Context wait-loop category uses the same numbers
export { isQuietTick };

// Tool results that look like errors but are normal flow (user said no / aborted)
const REJECTION_PATTERNS = [
  "The user doesn't want to proceed with this tool use",
  '[Request interrupted by user',
];

export type FindingType =
  | 'duplicate_call'
  | 'failed_call'
  | 'oversized_output'
  | 'context_spike'
  | 'cache_dead'
  | 'thinking_heavy'
  | 'long_turn'
  | 'loop_streak'
  | 'stall_streak'
  | 'wait_loop'
  | 'cycle_motif'
  | 'probe_no_progress';

export interface Finding {
  type: FindingType;
  /** Measured input exposure before waste allocation, including observations. */
  lowGrowth?: LowGrowthEvidence & { rereadTokens: number; rounds: number };
  /** #84: 'waste' books redundant tokens; 'observation' reports a signal and books nothing */
  kind: 'waste' | 'observation';
  severity: 'low' | 'medium' | 'high';
  tokensWasted: number;
  /** waste priced at the shared table with cache residency (#82) — absent when a needed round is unpriced or nothing was booked */
  wastedUsd?: number;
  /** the same waste in input-token equivalents (#82) */
  tokensWastedInputEq?: number;
  /** 'measured' — amount from API counters (contextSize/contextDelta/usage); 'estimated' — chars/4 sizes (#82) */
  basis: 'measured' | 'estimated';
  turnIndex?: number;
  summary: string;
  /** #85 per-round attribution, only when computeFindings runs with withSources:
   * the ledger round whose billing carried the served tokens (round claims:
   * the round itself; result claims: the first round that bills the result;
   * round 0 = never billed — session ended first). thinking_heavy has no
   * claims → no sources (its $ spans the whole turn). */
  sources?: FindingSource[];
}

export interface FindingSource {
  round: number;
  tokens: number;
  usd?: number;
}

// one booking request against a token source: `round:<index>` caps at the
// round's contextSize, `result:<toolUseId>` caps at the result's estimated
// tokens. Overlapping findings must not double-book a source (the corpus
// invariant wasted-le-billed tripped on 9/868 real sessions when they did)
interface Claim {
  owner: string;
  want: number;
  cap: number;
  /** $ per claimed token at the shared table (#82); absent = unpriced source */
  usdRate?: number;
  /** input-token equivalents per claimed token (#82) */
  inputEqRate?: number;
  /** 1-based ledger round that first bills the claimed tokens (#85 sources) */
  billedOn?: number;
}

// internal shape during computeFindings: `tokensWasted` holds the RAW amount
// until the allocation pass replaces it with the non-overlapping share;
// `free` is uncontested waste (failed-call args, thinking estimate)
type FindingCandidate = Finding & {
  free?: number;
  claims?: Claim[];
  freeUsd?: number;
  freeInputEq?: number;
};

// #84 non-overlapping attribution: claims on the same token source are served
// top-down in this documented TYPE order (waste certainty, most specific
// first); a finding gets only the unclaimed remainder and stays visible with
// 0 when fully overlapped. The old severity+size order made the winner depend
// on raw amounts; the type order is fixed. result:<id> owners (a call's own
// output) come first, then round:<index> owners (a round's whole context).
// Observations (context_spike, long_turn) claim nothing and sort last.
export const WASTE_TYPE_PRIORITY: FindingType[] = [
  // result:<toolUseId> — the call's own output tokens
  'failed_call', // an error result is waste with certainty
  'loop_streak', // back-to-back identical repeats
  'duplicate_call', // repeats after intervening work
  'probe_no_progress', // same-result re-asks
  'oversized_output', // weakest claim — the data may be legitimately needed
  // round:<index> — the round's whole context
  'cache_dead', // the round billed entirely as fresh input
  'stall_streak', // only repeated failures claim low-growth rounds
  'wait_loop', // idle quiet ticks
  'cycle_motif', // repeating motif rounds
];

// each token source books at most once: claims are served in the sorted order
// (type priority, then severity, then raw size), a finding gets only the
// unclaimed remainder and stays visible with 0 when fully overlapped. Dollars
// (#82) follow the served tokens at the owner's per-token rate; an owner with
// no rate (unpriced) or a finding with an unpriced free part books no dollars
// at all.
function allocateWaste(findings: FindingCandidate[], withSources = false): void {
  const remaining = new Map<string, number>();
  const ownerUsdRate = new Map<string, number>();
  const ownerEqRate = new Map<string, number>();
  const ownerPriced = new Map<string, boolean>();
  for (const f of findings) {
    let allocated = f.free ?? 0;
    // a finding with an uncontested free part needs its dollars priced upfront;
    // claims-only findings start at 0 — their claims decide the pricing
    let usd = f.free !== undefined ? f.freeUsd : 0;
    let eq = f.free !== undefined ? f.freeInputEq : 0;
    // #85: served amounts per billed-on round; the free part rides along on the
    // first claim's round (it bills next to it), claim-less findings (thinking)
    // get none — the baseline CLI distributes them over the turn
    const byRound = new Map<number, { tokens: number; usd: number; priced: boolean }>();
    const record = (round: number, tokens: number, usdPart: number | undefined): void => {
      const slot = byRound.get(round) ?? { tokens: 0, usd: 0, priced: true };
      slot.tokens += tokens;
      if (slot.priced && usdPart !== undefined) slot.usd += usdPart;
      else slot.priced = false;
      byRound.set(round, slot);
    };
    if (withSources && (f.free ?? 0) > 0 && f.claims?.length) {
      const on = f.claims[0].billedOn ?? 0;
      record(on, f.free!, f.freeUsd);
    }
    for (const claim of f.claims ?? []) {
      if (!remaining.has(claim.owner)) {
        remaining.set(claim.owner, claim.cap);
        // the owner's rate comes from the first (highest-priority) claimant —
        // result owners price identically for every claimant anyway
        ownerUsdRate.set(claim.owner, claim.usdRate ?? 0);
        ownerEqRate.set(claim.owner, claim.inputEqRate ?? 0);
        ownerPriced.set(claim.owner, claim.usdRate !== undefined);
      }
      const left = remaining.get(claim.owner) ?? 0;
      const take = Math.min(claim.want, left);
      remaining.set(claim.owner, left - take);
      allocated += take;
      usd =
        ownerPriced.get(claim.owner) && usd !== undefined
          ? usd + take * (ownerUsdRate.get(claim.owner) ?? 0)
          : undefined;
      eq =
        ownerPriced.get(claim.owner) && eq !== undefined
          ? eq + take * (ownerEqRate.get(claim.owner) ?? 0)
          : undefined;
      if (withSources) {
        const priced = ownerPriced.get(claim.owner) ?? false;
        record(
          claim.billedOn ?? 0,
          take,
          priced ? take * (ownerUsdRate.get(claim.owner) ?? 0) : undefined
        );
      }
    }
    f.tokensWasted = allocated;
    if (usd !== undefined && usd > 0) f.wastedUsd = usd;
    if (eq !== undefined && eq > 0) f.tokensWastedInputEq = eq;
    if (withSources && byRound.size > 0) {
      f.sources = [...byRound.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([round, s]) => ({ round, tokens: s.tokens, ...(s.priced ? { usd: s.usd } : {}) }));
    }
  }
}

// run of back-to-back identical calls being tracked for loop_streak
interface StreakState {
  count: number;
  tokens: number;
  errors: number;
  turn?: number;
  start: Date;
  end: Date;
  members: { id: string; tok: number; rates?: TokenRates; billedOn?: number }[];
}

export interface RoundRow {
  index: number;
  timestamp: Date;
  turnIndex: number;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** cache-write TTL split from usage.cache_creation (#72); absent → whole cacheCreationTokens prices at the 5m rate */
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  outputTokens: number;
  contextSize: number;
  contextDelta: number;
  /** billed-thinking estimate (#83): output_tokens − visible output, chars/4 */
  thinkingTokens: number;
  tools: string[];
  /** tool-result tokens that landed between the previous request and this one — the contextDelta source (#89) */
  resultTokens: number;
  /** user/meta text injected in the same gap (skill body, attachment, user prompt) (#89) */
  injectedTextTokens: number;
  /** router-retry copy of the previous round — counted in sums, excluded from findings (#15) */
  isRetryCopy?: boolean;
}

export interface TurnRow {
  index: number;
  start: Date;
  /** active work time: inter-round gaps capped at TURN_IDLE_GAP_CAP_MINUTES */
  activeMinutes: number;
}

export interface SessionLedger {
  turns: TurnRow[];
  rounds: RoundRow[];
  totals: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
    billedTokens: number;
    rereadShare: number;
    thinkingTokens: number;
    noUsageRounds: number;
    retryCopies: number;
    longestTurn?: { turn: number; activeMinutes: number; rounds: number };
    costUsd?: number;
    costPartial?: boolean;
  };
  models: string[];
  durationMs: number;
  /** sum of turn activeMinutes — API work time, idle excluded (the honest "how long did it run") */
  activeMinutes: number;
  billing: BillingScheme;
}

// =============================================================================
// Ledger (port of the validated prototype)
// =============================================================================

// #83: billed thinking — the raw chain of thought never comes back (thinking
// blocks hold a summary, often ''), the PAID thinking sits inside
// output_tokens. Estimate = output − visible output (text blocks + tool_use
// inputs at chars/4), floored at 0.
function billedThinkingTokens(msg: ParsedMessage): number {
  const output = msg.usage?.output_tokens ?? 0;
  let visibleChars = 0;
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === 'text') visibleChars += block.text.length;
    }
  }
  for (const call of msg.toolCalls) visibleChars += JSON.stringify(call.input).length;
  return Math.max(0, output - Math.ceil(visibleChars / 4));
}

// active work time of a turn: gaps between consecutive rounds, each capped —
// hours of orchestrator silence between pings count as zero, not as a "turn".
// Returns fractional minutes; only displayed totals are rounded (issue #91)
export function turnActiveMinutes(rounds: RoundRow[]): number {
  let ms = 0;
  for (let i = 1; i < rounds.length; i++) {
    const gap = rounds[i].timestamp.getTime() - rounds[i - 1].timestamp.getTime();
    ms += Math.min(Math.max(gap, 0), TURN_IDLE_GAP_CAP_MINUTES * 60000);
  }
  return ms / 60000;
}

// one grouping of rounds by turn, shared by totals, findings and the report
function roundsByTurn(rounds: RoundRow[]): Map<number, RoundRow[]> {
  const byTurn = new Map<number, RoundRow[]>();
  for (const r of rounds) {
    const list = byTurn.get(r.turnIndex);
    if (list) list.push(r);
    else byTurn.set(r.turnIndex, [r]);
  }
  return byTurn;
}

const countTools = (rs: RoundRow[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const r of rs) {
    for (const name of r.tools) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
};

export function totalsFromRounds(rounds: RoundRow[]): SessionLedger['totals'] {
  const t = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    billedTokens: 0,
    rereadShare: 0,
    thinkingTokens: 0,
  };
  let costUsd = 0;
  let unpriced = false;
  for (const r of rounds) {
    t.inputTokens += r.inputTokens;
    t.cacheReadTokens += r.cacheReadTokens;
    t.cacheCreationTokens += r.cacheCreationTokens;
    t.outputTokens += r.outputTokens;
    t.thinkingTokens += r.thinkingTokens;
    const c = roundCostUsd(r);
    if (c === null) unpriced = true;
    else costUsd += c;
  }
  t.billedTokens = t.inputTokens + t.cacheReadTokens + t.cacheCreationTokens + t.outputTokens;
  t.rereadShare = t.billedTokens > 0 ? t.cacheReadTokens / t.billedTokens : 0;
  const noUsageRounds = rounds.filter((r) => r.contextSize === 0).length;
  const retryCopies = rounds.filter((r) => r.isRetryCopy === true).length;
  let longestTurn: SessionLedger['totals']['longestTurn'];
  for (const [turn, rs] of roundsByTurn(rounds)) {
    const active = turnActiveMinutes(rs);
    if (!longestTurn || active > longestTurn.activeMinutes) {
      longestTurn = { turn, activeMinutes: active, rounds: rs.length };
    }
  }
  return {
    ...t,
    noUsageRounds,
    retryCopies,
    ...(longestTurn ? { longestTurn } : {}),
    ...(costUsd > 0 ? { costUsd, costPartial: unpriced } : {}),
  };
}

export interface ModelBreakdownRow {
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  billedTokens: number;
  costUsd?: number;
}

// --breakdown: per-model token/cost totals; costUsd dropped when any round of
// that model is unpriced (no partial per-model figures). withCost=false is the
// --no-cost mode: no cost figures at all.
export function breakdownFromRounds(rounds: RoundRow[], withCost = true): ModelBreakdownRow[] {
  const byModel = new Map<string, ModelBreakdownRow>();
  for (const r of rounds) {
    let row = byModel.get(r.model);
    if (!row) {
      row = {
        model: r.model,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        billedTokens: 0,
      };
      byModel.set(r.model, row);
    }
    row.inputTokens += r.inputTokens;
    row.cacheReadTokens += r.cacheReadTokens;
    row.cacheCreationTokens += r.cacheCreationTokens;
    row.outputTokens += r.outputTokens;
    row.billedTokens += r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens + r.outputTokens;
    if (withCost) {
      const c = roundCostUsd(r);
      if (c === null) delete row.costUsd;
      else row.costUsd = (row.costUsd ?? 0) + c;
    }
  }
  return [...byModel.values()].sort((a, b) => b.billedTokens - a.billedTokens);
}

// --since/--until: keep rounds inside the window, recompute everything derived
export function filterLedgerByDate(
  ledger: SessionLedger,
  since?: Date,
  until?: Date
): SessionLedger {
  if (!since && !until) return ledger;
  const rounds = ledger.rounds.filter((r) => inDateRange(r.timestamp, since, until));
  const keptTurns = new Set(rounds.map((r) => r.turnIndex));
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  for (const r of rounds) {
    minTs = Math.min(minTs, r.timestamp.getTime());
    maxTs = Math.max(maxTs, r.timestamp.getTime());
  }
  // turns are copies: activeMinutes must reflect the filtered window, not the
  // whole session
  const byTurn = roundsByTurn(rounds);
  const turns = ledger.turns
    .filter((t) => keptTurns.has(t.index))
    .map((t) => ({ ...t, activeMinutes: turnActiveMinutes(byTurn.get(t.index) ?? []) }));
  return {
    turns,
    rounds,
    totals: totalsFromRounds(rounds),
    models: [...new Set(rounds.map((r) => r.model))],
    durationMs: Number.isFinite(minTs) ? Math.max(0, maxTs - minTs) : 0,
    activeMinutes: turns.reduce((s, t) => s + t.activeMinutes, 0),
    billing: detectBillingScheme(rounds),
  };
}

// router retries re-log the same response without a requestId (#15): identical
// counters, seconds apart. Comparison anchors on the last real round — ghosts
// (#14) and copies themselves never anchor, so ghost runs don't false-match and
// a ghost between original and copy doesn't hide the copy. Used by both the
// ledger (round flags) and findings (skip the copies' tool calls).
export function getRetryCopyMessageIds(allMessages: ParsedMessage[]): Set<string> {
  const copies = new Set<string>();
  let anchor: {
    model: string;
    input: number;
    cr: number;
    cw: number;
    out: number;
    ts: number;
  } | null = null;
  for (const msg of deduplicateByRequestId(allMessages)) {
    if (isParsedUserChunkMessage(msg)) continue;
    if (msg.type !== 'assistant' || msg.isSidechain) continue;
    if (!msg.usage || msg.model === '<synthetic>') continue;
    const u = msg.usage;
    const input = u.input_tokens ?? 0;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    const output = u.output_tokens ?? 0;
    const isCopy =
      anchor !== null &&
      !msg.requestId &&
      anchor.model === (msg.model ?? 'unknown') &&
      anchor.input === input &&
      anchor.cr === cacheRead &&
      anchor.cw === cacheWrite &&
      anchor.out === output &&
      msg.timestamp.getTime() - anchor.ts <= 120_000;
    if (isCopy) copies.add(msg.uuid);
    if (input + cacheRead + cacheWrite > 0 && !isCopy) {
      anchor = {
        model: msg.model ?? 'unknown',
        input,
        cr: cacheRead,
        cw: cacheWrite,
        out: output,
        ts: msg.timestamp.getTime(),
      };
    }
  }
  return copies;
}

export function buildLedger(allMessages: ParsedMessage[]): SessionLedger {
  const messages = deduplicateByRequestId(allMessages);
  const retryCopies = getRetryCopyMessageIds(messages);

  const turns: TurnRow[] = [];
  const rounds: RoundRow[] = [];
  const models = new Set<string>();
  let currentTurn: TurnRow | null = null;
  let prevContext = 0;
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  // #89: everything that lands between request N−1 and request N — tool results
  // of round N−1's calls + user/meta text (skill bodies, attachments, prompts).
  // Round N's contextDelta is made of THIS gap, not of round N's own calls.
  let gapToolTok = 0;
  let gapTextTok = 0;

  const newTurn = (ts: Date): TurnRow => {
    const turn: TurnRow = { index: turns.length + 1, start: ts, activeMinutes: 0 };
    turns.push(turn);
    currentTurn = turn;
    return turn;
  };

  for (const msg of messages) {
    minTs = Math.min(minTs, msg.timestamp.getTime());
    maxTs = Math.max(maxTs, msg.timestamp.getTime());

    if (msg.isCompactSummary) continue; // structural message — not a turn (app numbering, jsonl.ts:545)
    // transcript turns only: real user messages and teammate relays (#99 —
    // the chips' numbering), sidechain lines are the subagent's own context
    if ((isParsedUserChunkMessage(msg) || isParsedTeammateRelayMessage(msg)) && !msg.isSidechain) {
      gapTextTok += estimateTokens(injectedText(msg.content));
      newTurn(msg.timestamp);
      continue;
    }
    if (msg.isSidechain) continue; // subagent context — never lands in the parent's gap
    if (msg.type !== 'assistant') {
      // user/meta carrier between rounds: tool results + injected text
      for (const r of msg.toolResults) gapToolTok += estimateResultTokens(r.content);
      gapTextTok += estimateTokens(injectedText(msg.content));
      continue;
    }
    if (!msg.usage || msg.model === '<synthetic>') continue;

    const turn = currentTurn ?? newTurn(msg.timestamp);
    const u = msg.usage;
    const input = u.input_tokens ?? 0;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    const output = u.output_tokens ?? 0;
    // TTL split only counts when there is a write to split (#72)
    const ttlSplit = cacheWrite > 0 ? u.cache_creation : undefined;
    const contextSize = input + cacheRead + cacheWrite;
    // #83: billed-thinking estimate, not the returned thinking text
    const think = billedThinkingTokens(msg);
    const model = msg.model ?? 'unknown';
    const tools = msg.toolCalls.map((tc) => tc.name);

    const isRetryCopy = retryCopies.has(msg.uuid);

    const round: RoundRow = {
      index: rounds.length + 1,
      timestamp: msg.timestamp,
      turnIndex: turn.index,
      model,
      inputTokens: input,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
      cacheWrite5mTokens: ttlSplit ? (ttlSplit.ephemeral_5m_input_tokens ?? 0) : undefined,
      cacheWrite1hTokens: ttlSplit ? (ttlSplit.ephemeral_1h_input_tokens ?? 0) : undefined,
      outputTokens: output,
      contextSize,
      // empty rounds (provider ghosts, #14) must not drag the baseline to 0
      contextDelta: rounds.length === 0 || contextSize === 0 ? 0 : contextSize - prevContext,
      thinkingTokens: think,
      tools,
      // ghosts (#14) book no gap: contextSize 0 swallows nothing, the gap
      // belongs to the next request that actually grows the context
      resultTokens: contextSize > 0 ? gapToolTok : 0,
      injectedTextTokens: contextSize > 0 ? gapTextTok : 0,
      isRetryCopy: isRetryCopy || undefined,
    };
    if (contextSize > 0) {
      gapToolTok = 0;
      gapTextTok = 0;
      prevContext = contextSize;
    }
    rounds.push(round);
    models.add(model);
  }

  const byTurn = roundsByTurn(rounds);
  for (const turn of turns) {
    turn.activeMinutes = turnActiveMinutes(byTurn.get(turn.index) ?? []);
  }

  return {
    turns,
    rounds,
    totals: totalsFromRounds(rounds),
    models: [...models],
    durationMs: Number.isFinite(minTs) ? Math.max(0, maxTs - minTs) : 0,
    activeMinutes: turns.reduce((s, t) => s + t.activeMinutes, 0),
    billing: detectBillingScheme(rounds),
  };
}

// =============================================================================
// Findings
// =============================================================================

export { bashStem, normalizeCallKey } from '@shared/utils/callKey';

function resultText(content: string | unknown[]): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

// An image result bills as vision tokens, not chars/4 of its base64 payload —
// Anthropic resizes images into a ~1.6k-token vision budget (pricing page:
// (w·h)/750 after resize). Counting the base64 string priced one screenshot at
// 155k "tokens" (~$0.18) and tripped wasted-usd-le-cost on a real session.
// ponytail: fixed budget; decode w/h from the payload headers if the ≤2x error matters
const IMAGE_RESULT_TOKENS = 1600;

/** result size in tokens: identical to estimateTokens(resultText(...)) for
 * text-only results; each image block swaps its base64 payload for the vision budget */
function estimateResultTokens(content: string | unknown[]): number {
  if (typeof content === 'string') return estimateTokens(content);
  let images = 0;
  const textOnly = content.filter((b) => {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'image') {
      images += 1;
      return false;
    }
    return true;
  });
  return estimateTokens(JSON.stringify(textOnly)) + images * IMAGE_RESULT_TOKENS;
}

// text payload of a user message: string content or text blocks only —
// tool_result blocks are counted via toolResults, so counting the whole
// array here would double them (#89)
function injectedText(content: ParsedMessage['content']): string {
  if (typeof content === 'string') return content;
  let text = '';
  for (const block of content) {
    if (block.type === 'text') text += `${block.text}\n`;
  }
  return text;
}

// #89: round N's contextDelta is what landed AFTER round N−1's calls — their
// tool results plus any user/meta text between the requests. The spike round's
// own `tools` are the response to the already-grown context, not the cause.
export function contextSpikeSummary(prev: RoundRow | undefined, r: RoundRow): string {
  const span = `(${formatTokensCompact(r.contextSize - r.contextDelta)} → ${formatTokensCompact(r.contextSize)})`;
  const roundTag = prev ? `round ${prev.index}` : 'the previous round';
  const sources: string[] = [];
  if (r.resultTokens > 0) {
    sources.push(
      `~${formatTokensCompact(r.resultTokens)} tok of ${roundTag} results (${prev?.tools.join(', ') || 'tool calls'})`
    );
  }
  if (r.injectedTextTokens > 0) {
    sources.push(
      `~${formatTokensCompact(r.injectedTextTokens)} tok injected as user/meta text (skill body, attachment, user message — not a tool result)`
    );
  }
  const cause =
    sources.length > 0
      ? sources.join(' + ')
      : `${roundTag}'s own output (no tool result or injection recorded)`;
  return `context +${formatTokensCompact(r.contextDelta)} after ${cause} ${span}`;
}

// since/until scope the tool-call walk (duplicate/failed/oversized) to the same
// window as the ledger; the results map is still built from ALL messages, so a
// call inside the window resolves a result that landed after --until

// =============================================================================
// Residency pricing (#82) — what a token of waste costs in $ once it exists
// =============================================================================

interface TokenRates {
  usdRate?: number;
  inputEqRate?: number;
}

interface ResidencyPricer {
  /** result content of a call made at `ts`: write at its round + one cache read per later round */
  resultRates: (ts: number) => TokenRates | undefined;
  /** #85: 1-based ledger round that first bills content appearing at `ts` (the
   * write lands on the NEXT request); undefined — session ended, never billed */
  resultBillingRound: (ts: number) => number | undefined;
  /** a whole round's context at its actual input-side billing mix */
  roundRates: (r: RoundRow) => TokenRates | undefined;
  /** round lookup by 1-based ledger index (cycle findings carry roundIndex) */
  roundRatesByIndex: (index: number) => TokenRates | undefined;
  /** cache_dead: only the fresh-input premium over a cache read, not the context */
  premiumRates: (r: RoundRow) => TokenRates | undefined;
  /** one-shot fresh input (failed-call args) at the appearing round's input rate */
  inputRates: (ts: number) => TokenRates | undefined;
}

// Content appearing at round k is written to the cache once and re-read by
// every later round until a context drop (compaction) cuts it — buildLedger's
// negative contextDelta is that boundary. Ghost rounds (contextSize 0) read
// nothing but do not end residency. Unpriced rounds poison their whole span:
// a partial dollar figure would be worse than none.
function residencyPricer(ledger: SessionLedger): ResidencyPricer {
  const rounds = ledger.rounds;
  // readAfter[k] = Σ cache-read $/MTok over readable rounds after k
  const readAfter: (number | null)[] = [];
  if (rounds.length > 0) readAfter[rounds.length - 1] = 0;
  for (let k = rounds.length - 2; k >= 0; k--) {
    const next = rounds[k + 1];
    if (next.contextDelta < 0) {
      readAfter[k] = 0; // compaction cut — nothing older is re-read after this
      continue;
    }
    const tail = readAfter[k + 1];
    const p = next.contextSize > 0 ? priceForRound(next) : null;
    readAfter[k] = p && tail !== null ? p.cacheRead + tail : next.contextSize === 0 ? tail : null;
  }

  // the ledger round a call belongs to — its content lands in the gap after
  // that round (rounds and the walked messages are both time-sorted)
  let cursor = 0;
  const appearingRoundOf = (ts: number): number => {
    while (cursor + 1 < rounds.length && rounds[cursor + 1].timestamp.getTime() <= ts) {
      cursor += 1;
    }
    return rounds.length > 0 && rounds[cursor].timestamp.getTime() <= ts ? cursor : -1;
  };

  const rates = (perMTok: number, inputPerMTok: number): TokenRates => ({
    usdRate: perMTok / 1e6,
    inputEqRate: perMTok / inputPerMTok,
  });

  return {
    resultRates(ts: number): TokenRates | undefined {
      const k = appearingRoundOf(ts);
      if (k < 0) return undefined;
      // the content first bills as a cache WRITE on round k+1's request — it
      // cannot be READ there (it is not cached yet), so the reads start at
      // round k+2 until compaction cuts the residency
      const next = rounds[k + 1];
      if (!next) return { usdRate: 0, inputEqRate: 0 }; // never sent again — no future cost
      const p = priceForRound(next);
      const after = readAfter[k + 1];
      if (!p || after === null) return undefined;
      return rates(p.cacheWrite5m + after, p.input);
    },
    resultBillingRound(ts: number): number | undefined {
      const k = appearingRoundOf(ts);
      if (k < 0) return undefined;
      return rounds[k + 1]?.index; // the write lands on the request AFTER the appearing round
    },
    roundRates(r: RoundRow): TokenRates | undefined {
      const p = priceForRound(r);
      if (!p || r.contextSize === 0) return undefined;
      const cw5 = r.cacheWrite5mTokens ?? r.cacheCreationTokens;
      const cw1 = r.cacheWrite1hTokens ?? 0;
      const perMTok =
        r.inputTokens * p.input +
        r.cacheReadTokens * p.cacheRead +
        cw5 * p.cacheWrite5m +
        cw1 * p.cacheWrite1h;
      return rates(perMTok / r.contextSize, p.input);
    },
    roundRatesByIndex(index: number): TokenRates | undefined {
      const r = rounds[index - 1]; // ledger round indexes are 1-based
      return r ? this.roundRates(r) : undefined;
    },
    premiumRates(r: RoundRow): TokenRates | undefined {
      const p = priceForRound(r);
      if (!p) return undefined;
      return rates(p.input - p.cacheRead, p.input);
    },
    inputRates(ts: number): TokenRates | undefined {
      const k = appearingRoundOf(ts);
      if (k < 0) return undefined;
      const p = priceForRound(rounds[k]);
      if (!p) return undefined;
      return rates(p.input, p.input);
    },
  };
}

export function computeFindings(
  messages: ParsedMessage[],
  ledger: SessionLedger,
  since?: Date,
  until?: Date,
  // #85: attach per-round sources to waste findings (baseline CLI only —
  // snapshots, --json and tests keep the #84 shape without the extra field)
  withSources = false
): Finding[] {
  const findings: FindingCandidate[] = [];
  const th = WASTE_THRESHOLDS;
  const pricer = residencyPricer(ledger);

  // Round indices survive date filtering. Resolve them against the full
  // request stream used by buildLedger, including retry copies.
  let requests: ParsedMessage[] | undefined;
  const results = new Map<string, { content: string | unknown[]; isError: boolean }>();
  for (const msg of messages) {
    if (msg.isSidechain) continue;
    for (const r of msg.toolResults) {
      results.set(r.toolUseId, { content: r.content, isError: r.isError });
    }
  }

  // duplicate / failed / oversized — walk tool calls in order
  // re-logged router copies (#15) are skipped: their calls were already walked
  // with the original — counting them doubles duplicate/failed/oversized
  const retryCopies = getRetryCopyMessageIds(messages);
  const seen = new Map<
    string,
    {
      count: number;
      tokens: number;
      first: number;
      repeats: ({ id: string; tok: number; billedOn?: number } & TokenRates)[];
    }
  >();

  // loop_streak: the same call repeated back-to-back — model no-op loops
  // (Bash true x114) and env retry loops (same failure hammered). Turn
  // attribution walks the ledger's turn starts (sorted by construction).
  let turnCursor = 0;
  const turnOf = (ts: number): number | undefined => {
    const turns = ledger.turns;
    if (turns.length === 0 || ts < turns[0].start.getTime()) return undefined;
    while (turnCursor + 1 < turns.length && turns[turnCursor + 1].start.getTime() <= ts) {
      turnCursor += 1;
    }
    return turns[turnCursor].index;
  };
  let streakKey: string | null = null;
  let streak: StreakState | null = null;
  const flushStreak = (): void => {
    if (streak && streakKey && streak.count >= th.loopStreakMin) {
      const env = streak.errors === streak.count;
      findings.push({
        type: 'loop_streak',
        kind: 'waste',
        severity: streak.count >= 5 ? 'high' : 'medium',
        tokensWasted: streak.tokens,
        turnIndex: streak.turn,
        basis: 'estimated',
        summary: `${short(streakKey, 60)} — x${streak.count} back-to-back (${env ? 'env loop — every call failed' : 'no-op loop'}) ${hhmm(streak.start)}–${hhmm(streak.end)}`,
        claims: streak.members.map((m) => ({
          owner: `result:${m.id}`,
          want: m.tok,
          cap: m.tok,
          billedOn: m.billedOn,
          ...(m.rates ?? {}),
        })),
      });
    }
    streak = null;
    streakKey = null;
  };

  for (const msg of messages) {
    if (msg.isSidechain) continue;
    if (retryCopies.has(msg.uuid)) continue;
    if (!inDateRange(msg.timestamp, since, until)) continue;
    for (const call of msg.toolCalls) {
      // bashStem: `git show X | wc -l` variants bucket as one loop — same key
      // as the live LoopDetector and the inventory (one definition everywhere)
      const key = bashStem(normalizeCallKey(call.name, call.input));
      const result = results.get(call.id);
      const text = result ? resultText(result.content) : '';
      const resultTok = result ? estimateResultTokens(result.content) : 0;

      if (streak && streakKey === key) {
        streak.count += 1;
        streak.tokens += resultTok;
        // repeats only — the first call was legitimate, its result is not waste
        const memberRates = pricer.resultRates(msg.timestamp.getTime());
        streak.members.push({
          id: call.id,
          tok: resultTok,
          billedOn: pricer.resultBillingRound(msg.timestamp.getTime()),
          ...(memberRates ? { rates: memberRates } : {}),
        });
        if (result?.isError) streak.errors += 1;
        streak.end = msg.timestamp;
      } else {
        flushStreak();
        streakKey = key;
        streak = {
          count: 1,
          tokens: 0,
          errors: result?.isError ? 1 : 0,
          turn: turnOf(msg.timestamp.getTime()),
          start: msg.timestamp,
          end: msg.timestamp,
          members: [],
        };
      }

      if (result?.isError) {
        const rejected = REJECTION_PATTERNS.some((p) => text.includes(p));
        if (!rejected) {
          const inputTok = estimateTokens(JSON.stringify(call.input));
          const ir = pricer.inputRates(msg.timestamp.getTime());
          const rr = pricer.resultRates(msg.timestamp.getTime());
          findings.push({
            type: 'failed_call',
            kind: 'waste',
            severity: 'medium',
            tokensWasted: inputTok + resultTok,
            basis: 'estimated',
            summary: `${call.name} failed: ${short(text, 80)}`,
            // the call's own args are uncontested; the result competes with
            // oversized/duplicate/streak/probe claims on the same toolUseId —
            // the claim stays unconditional (unpriced drops only the rates),
            // otherwise the overlapped findings' raw booking would shift
            free: inputTok,
            ...(ir ? { freeUsd: inputTok * (ir.usdRate ?? 0), freeInputEq: inputTok } : {}),
            claims: [
              {
                owner: `result:${call.id}`,
                want: resultTok,
                cap: resultTok,
                billedOn: pricer.resultBillingRound(msg.timestamp.getTime()),
                ...(rr ?? {}),
              },
            ],
          });
        }
      }
      if (resultTok > th.oversizedOutputTokens) {
        findings.push({
          type: 'oversized_output',
          kind: 'waste',
          severity: 'medium',
          tokensWasted: resultTok,
          basis: 'estimated',
          summary: `${call.name} returned ~${formatTokensCompact(resultTok)} tok: ${short(call.name === 'Bash' ? asText(call.input.command) : JSON.stringify(call.input), 70)}`,
          claims: [
            {
              owner: `result:${call.id}`,
              want: resultTok,
              cap: resultTok,
              billedOn: pricer.resultBillingRound(msg.timestamp.getTime()),
              ...(pricer.resultRates(msg.timestamp.getTime()) ?? {}),
            },
          ],
        });
      }

      const prev = seen.get(key);
      if (prev) {
        prev.count += 1;
        prev.tokens += resultTok;
        prev.repeats.push({
          id: call.id,
          tok: resultTok,
          billedOn: pricer.resultBillingRound(msg.timestamp.getTime()),
          ...(pricer.resultRates(msg.timestamp.getTime()) ?? {}),
        });
      } else {
        seen.set(key, { count: 1, tokens: resultTok, first: resultTok, repeats: [] });
      }
    }
  }
  flushStreak();
  for (const [key, { count, tokens, first, repeats }] of seen) {
    if (count > 1) {
      const reread = tokens - first; // repeats only — the first read was legitimate
      findings.push({
        type: 'duplicate_call',
        kind: 'waste',
        severity: 'medium',
        tokensWasted: reread,
        basis: 'estimated',
        summary: `${short(key, 90)} — called ${count}x (~${formatTokensCompact(reread)} tok of results re-read)`,
        claims: repeats.map((rp) => ({
          owner: `result:${rp.id}`,
          want: rp.tok,
          cap: rp.tok,
          billedOn: rp.billedOn,
          usdRate: rp.usdRate,
          inputEqRate: rp.inputEqRate,
        })),
      });
    }
  }

  // context-side findings from the ledger
  for (let i = 0; i < ledger.rounds.length; i++) {
    const r = ledger.rounds[i];
    if (r.isRetryCopy) continue; // findings already reported for the original round
    if (r.contextDelta > th.contextSpikeTokens) {
      // prev = the round the delta is measured against — the last one with a
      // non-zero context (ghosts #14 don't update prevContext, same walk)
      let j = i - 1;
      while (j >= 0 && ledger.rounds[j].contextSize === 0) j--;
      const prev = ledger.rounds[j];
      findings.push({
        type: 'context_spike',
        // #84: an observation — a big growth is often legitimate (a needed
        // large file); recording the delta as loss would inflate the waste
        kind: 'observation',
        severity: 'high',
        // the summary carries the delta, sources and span; nothing is booked
        tokensWasted: 0,
        turnIndex: r.turnIndex,
        basis: 'measured',
        summary: contextSpikeSummary(prev, r),
      });
    }
    if (
      r.contextSize > th.cacheDeadContextTokens &&
      r.cacheReadTokens === 0 &&
      r.cacheCreationTokens === 0
    ) {
      findings.push({
        type: 'cache_dead',
        kind: 'waste',
        severity: 'high',
        tokensWasted: r.contextSize,
        turnIndex: r.turnIndex,
        basis: 'measured',
        summary: `no prompt caching: ${formatTokensCompact(r.contextSize)} tok billed as fresh input (model ${r.model})`,
        // #82: the dollars book only the fresh-input premium over a cache read
        claims: [
          {
            owner: `round:${r.index}`,
            want: r.contextSize,
            cap: r.contextSize,
            billedOn: r.index,
            ...(pricer.premiumRates(r) ?? {}),
          },
        ],
      });
    }
  }
  const byTurn = roundsByTurn(ledger.rounds);
  for (const turn of ledger.turns) {
    const rs = byTurn.get(turn.index) ?? [];
    const think = rs.reduce((s, r) => s + r.thinkingTokens, 0);
    if (think > th.thinkingHeavyTokens) {
      // billed thinking is output-side waste: price it at each round's output
      // rate; one unpriced round and the dollars stay absent (#82)
      let usd: number | undefined = 0;
      let eq: number | undefined = 0;
      for (const r of rs) {
        const p = priceForRound(r);
        if (!p) {
          usd = undefined;
          eq = undefined;
          break;
        }
        usd += (r.thinkingTokens * p.output) / 1e6;
        eq += r.thinkingTokens * (p.output / p.input);
      }
      findings.push({
        type: 'thinking_heavy',
        kind: 'waste',
        severity: 'low',
        tokensWasted: think,
        turnIndex: turn.index,
        basis: 'estimated',
        summary: `thinking ~${formatTokensCompact(think)} tok in turn ${turn.index}`,
        free: think, // estimate — no competing claimant books thinking
        ...(usd !== undefined && eq !== undefined ? { freeUsd: usd, freeInputEq: eq } : {}),
      });
    }
    if (turn.activeMinutes >= th.longTurnActiveMinutes) {
      const calls = rs.reduce((s, r) => s + r.tools.length, 0);
      const top = [...countTools(rs)]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([n, c]) => `${n} ${c}`)
        .join(', ');
      findings.push({
        type: 'long_turn',
        kind: 'observation', // #84: explicit — same semantics as before
        severity: 'high',
        basis: 'measured',
        // observation, not waste — unlike other findings this books no redundant
        // tokens (the summary carries the activity numbers), so consumers summing
        // tokensWasted don't count a healthy turn's whole billing as waste
        tokensWasted: 0,
        turnIndex: turn.index,
        summary: `active ${Math.round(turn.activeMinutes)} min, ${calls} tool calls (${top || 'no tools'})`,
      });
    }
    // A tick is an IDLE round (no tool call) — see isQuietTick in loopPolicy:
    // with a large baseline context, ordinary working rounds (short tool
    // calls) would otherwise satisfy the context/output thresholds too
    const ticks = rs.filter(
      (r) => !r.isRetryCopy && isQuietTick(r.contextSize, r.outputTokens, r.tools.length)
    );
    if (ticks.length >= th.waitLoopTicks) {
      const wasted = ticks.reduce((s, r) => s + r.contextSize, 0);
      findings.push({
        type: 'wait_loop',
        kind: 'waste',
        severity: ticks.length >= 20 ? 'high' : 'medium',
        tokensWasted: wasted,
        turnIndex: turn.index,
        basis: 'measured',
        summary: `wait-loop: ${ticks.length} quiet rounds re-read ~${formatTokensCompact(wasted)} tok (≤300 tok of output each)`,
        claims: ticks.map((r) => ({
          owner: `round:${r.index}`,
          want: r.contextSize,
          cap: r.contextSize,
          billedOn: r.index,
          ...(pricer.roundRates(r) ?? {}),
        })),
      });
    }

    // A stall is the tool-call counterpart of a quiet tick: rounds that MAKE
    // calls yet stop growing the context (echo-marker loops like `echo w/v/u`
    // — distinct args, so the repeat-key walk above sees no streak). See
    // isStalledRound in loopPolicy.
    let stallRounds: RoundRow[] = [];
    const flushStall = (): void => {
      if (stallRounds.length >= th.loopStreakMin) {
        const stallStart = stallRounds[0];
        const stallEnd = stallRounds[stallRounds.length - 1];
        const rereadTokens = stallRounds.reduce((s, r) => s + r.contextSize, 0);
        requests ??= deduplicateByRequestId(messages).filter(
          (m) =>
            m.type === 'assistant' &&
            !m.isSidechain &&
            !m.isCompactSummary &&
            !!m.usage &&
            m.model !== '<synthetic>'
        );
        const evidence = assessLowGrowth(
          Math.max(0, stallEnd.timestamp.getTime() - stallStart.timestamp.getTime()),
          stallRounds.map(
            (r) =>
              requests?.[r.index - 1]?.toolCalls.map(({ id, name, input, inputMissing }) => ({
                name,
                input: inputMissing ? undefined : input,
                result: results.get(id),
              })) ?? []
          )
        );
        const confirmed = evidence.progress === 'repeated_failure';
        findings.push({
          type: 'stall_streak',
          kind: confirmed ? 'waste' : 'observation',
          severity: confirmed && stallRounds.length >= 5 ? 'high' : 'medium',
          tokensWasted: confirmed ? rereadTokens : 0,
          lowGrowth: { ...evidence, rereadTokens, rounds: stallRounds.length },
          turnIndex: turn.index,
          basis: 'measured',
          summary: `low growth: ${stallRounds.length} rounds re-read ~${formatTokensCompact(rereadTokens)} tok — ${evidence.reason} (${evidence.confidence} confidence) ${hhmm(stallStart.timestamp)}–${hhmm(stallEnd.timestamp)}`,
          claims: !confirmed
            ? undefined
            : stallRounds.map((r) => ({
                owner: `round:${r.index}`,
                want: r.contextSize,
                cap: r.contextSize,
                billedOn: r.index,
                ...(pricer.roundRates(r) ?? {}),
              })),
        });
      }
      stallRounds = [];
    };
    let stallPrev = 0;
    for (const r of rs) {
      if (r.isRetryCopy) continue; // copies already walked with their original
      if (isStalledRound(stallPrev, r.contextSize, r.outputTokens, r.tools.length)) {
        stallRounds.push(r);
      } else {
        flushStall();
      }
      // ghost rounds must not drag the baseline (same rule as buildLedger)
      if (r.contextSize > 0) stallPrev = r.contextSize;
    }
    flushStall();
  }

  const order = { high: 0, medium: 1, low: 2 } as const;
  findings.push(...detectCycleFindings(messages, ledger, results));
  // #84: the documented type priority decides which overlapping finding keeps
  // the tokens — the allocation pass below serves claims in exactly this
  // order, so the direction is load-bearing; observations book nothing and
  // sort last for display
  const prio = (f: FindingCandidate): number => {
    const i = WASTE_TYPE_PRIORITY.indexOf(f.type);
    return i === -1 ? WASTE_TYPE_PRIORITY.length : i;
  };
  findings.sort(
    (a, b) =>
      prio(a) - prio(b) || order[a.severity] - order[b.severity] || b.tokensWasted - a.tokensWasted
  );
  allocateWaste(findings, withSources);
  return findings.map(
    ({ free: _free, claims: _claims, freeUsd: _freeUsd, freeInputEq: _freeInputEq, ...finding }) =>
      finding
  );
}

// =============================================================================
// Session waste totals (#84) — one trustworthy «how much of it was waste»
// =============================================================================

export interface SessionWasteTotals {
  /** non-overlapping waste tokens: Σ tokensWasted over kind 'waste' findings */
  tokensWasted: number;
  /** Σ wastedUsd over priced waste findings; absent when nothing was priced */
  wastedUsd?: number;
  /** some waste tokens found no price row — wastedUsd is a lower bound */
  wasteUsdPartial: boolean;
  /** wastedUsd / session cost (#84); absent when either side is unknown */
  wasteShare?: number;
}

/** Non-overlapping session waste: observations are excluded by kind, the
 * non-overlapping guarantee comes from the claim allocation. Consumers:
 * analyze:session (text + --json) and session:sums — one helper, no drift. */
export function sessionWasteTotals(findings: Finding[], ledger: SessionLedger): SessionWasteTotals {
  let tokensWasted = 0;
  let usd = 0;
  let priced = false;
  let partial = false;
  for (const f of findings) {
    if (f.kind !== 'waste') continue;
    tokensWasted += f.tokensWasted;
    if (f.tokensWasted > 0 && f.wastedUsd === undefined) partial = true;
    if (f.wastedUsd !== undefined) {
      usd += f.wastedUsd;
      priced = true;
    }
  }
  const cost = ledger.totals.costUsd;
  return {
    tokensWasted,
    ...(priced ? { wastedUsd: usd } : {}),
    wasteUsdPartial: partial,
    ...(priced && cost !== undefined && cost > 0 ? { wasteShare: usd / cost } : {}),
  };
}

export function short(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length <= n ? flat : `${flat.slice(0, n - 1)}…`;
}

// =============================================================================
// Tool-result inventory (#85) — the naive "largest results" baseline walks the
// same sources as the detector (dedup, no sidechains, no retry copies)
// =============================================================================

export interface ToolResultRow {
  id: string;
  /** estimated result tokens (chars/4), same sizing as the findings' claims */
  tokens: number;
  /** $ per token at the result's residency (#82); 0 = never billed again */
  usdRate?: number;
}

export function listToolResults(messages: ParsedMessage[], ledger: SessionLedger): ToolResultRow[] {
  const results = new Map<string, { content: string | unknown[]; isError: boolean }>();
  for (const msg of messages) {
    if (msg.isSidechain) continue;
    for (const r of msg.toolResults) {
      results.set(r.toolUseId, { content: r.content, isError: r.isError });
    }
  }
  const retryCopies = getRetryCopyMessageIds(messages);
  const pricer = residencyPricer(ledger);
  const out: ToolResultRow[] = [];
  for (const msg of messages) {
    if (msg.isSidechain) continue;
    if (retryCopies.has(msg.uuid)) continue;
    for (const call of msg.toolCalls) {
      const result = results.get(call.id);
      if (!result) continue;
      const tokens = estimateResultTokens(result.content);
      if (tokens <= 0) continue;
      out.push({
        id: call.id,
        tokens,
        usdRate: pricer.resultRates(msg.timestamp.getTime())?.usdRate,
      });
    }
  }
  return out;
}

// =============================================================================
// Cycle detection — «цикл или длинный ход»
// =============================================================================

// ponytail: calibration knobs — tune after live runs on real sessions
const CYCLE = { minLen: 3, maxLen: 5, minRepeats: 3 } as const;

// Edit/Write results are "updated successfully" by construction — a repeated
// successful mutation is not a probe; probes return DATA (Bash/Read/Grep/…)
const MUTATING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/** first + last non-empty line — cheap discriminator (pytest tail, refusal
 * reason); full texts differ in noise while meaning stays the same */
// ponytail: upgrade to fuzzy compare if false positives show up
function resultSignature(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  // last line only — the verdict line (pytest tail, refusal summary); first
  // lines are banners (config/vacancy echo) that differ across retries.
  // Volatile ids (run uuids, hashes) are stripped — they differ per attempt.
  return (lines[lines.length - 1] ?? '').replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    '<id>'
  );
}

interface CycleRound {
  turnIndex: number;
  /** ledger round index — the waste-claim owner key (round:<index>) */
  roundIndex: number;
  contextSize: number;
  timestamp: Date;
  calls: { id: string; toolName: string; key: string; sig: string; tok: number }[];
}

/**
 * Findings invisible to the streak/stall walks: a repeating SEQUENCE of
 * distinct calls (edit → lint → test → battle run) where context keeps
 * growing — diagnose-fix-verify churn. Plus the no-progress signal: a probe
 * call re-run with an identical result signature. Called from
 * computeFindings so every consumer (text + json) gets them.
 */
export function detectCycleFindings(
  messages: ParsedMessage[],
  ledger: SessionLedger,
  results: Map<string, { content: string | unknown[]; isError: boolean }>,
  pricer: ResidencyPricer = residencyPricer(ledger)
): FindingCandidate[] {
  const findings: FindingCandidate[] = [];
  // same round source as buildLedger (dedup + filters), retry copies dropped
  // on both sides — positional zip with ledger.rounds; drift → skip whole
  // detection (ponytail: the lists have matched on every real session so far)
  const retryCopies = getRetryCopyMessageIds(messages);
  const msgs = deduplicateByRequestId(messages).filter(
    (m) =>
      m.type === 'assistant' &&
      !m.isSidechain &&
      !!m.usage &&
      m.model !== '<synthetic>' &&
      !retryCopies.has(m.uuid)
  );
  const ledgerRounds = ledger.rounds.filter((r) => !r.isRetryCopy);
  if (msgs.length !== ledgerRounds.length) return findings;

  const rounds: CycleRound[] = msgs.map((m, i) => ({
    turnIndex: ledgerRounds[i].turnIndex,
    roundIndex: ledgerRounds[i].index,
    contextSize: ledgerRounds[i].contextSize,
    timestamp: ledgerRounds[i].timestamp,
    calls: m.toolCalls.map((c) => {
      const res = results.get(c.id);
      const text = res ? resultText(res.content) : '';
      return {
        id: c.id,
        toolName: c.name,
        key: bashStem(normalizeCallKey(c.name, c.input)),
        sig: res ? resultSignature(text) : '',
        tok: res ? estimateResultTokens(res.content) : 0,
      };
    }),
  }));

  const byTurn = new Map<number, CycleRound[]>();
  for (const r of rounds) {
    const list = byTurn.get(r.turnIndex);
    if (list) list.push(r);
    else byTurn.set(r.turnIndex, [r]);
  }

  for (const [turnIndex, rs] of byTurn) {
    // motif = a window of L rounds repeating consecutively ≥ CYCLE.minRepeats;
    // longest L wins, one pass at that L per turn (no re-scan of consumed
    // regions at smaller L — same cycle, not a second finding)
    for (let L = CYCLE.maxLen; L >= CYCLE.minLen; L--) {
      let hit = false;
      let i = 0;
      while (i + L * CYCLE.minRepeats <= rs.length) {
        let reps = 1;
        const eq = (a: number, b: number): boolean => {
          for (let k = 0; k < L; k++) {
            if (
              rs[a + k].calls.length !== rs[b + k].calls.length ||
              rs[a + k].calls.some((c, j) => c.key !== rs[b + k].calls[j].key)
            ) {
              return false;
            }
          }
          return true;
        };
        while (i + (reps + 1) * L <= rs.length && eq(i, i + reps * L)) reps += 1;
        if (reps >= CYCLE.minRepeats) {
          hit = true;
          const motif = rs
            .slice(i, i + L)
            .map((r) => short(r.calls.map((c) => c.key).join('+') || '—', 24))
            .join(' → ');
          const wasted = rs.slice(i + L, i + reps * L).reduce((s, r) => s + r.contextSize, 0);
          findings.push({
            type: 'cycle_motif',
            kind: 'waste',
            severity: reps >= 4 ? 'high' : 'medium',
            tokensWasted: wasted,
            turnIndex,
            basis: 'measured',
            summary: `cycle: ${motif} — x${reps} repeats re-read ~${formatTokensCompact(wasted)} tok ${hhmm(rs[i].timestamp)}–${hhmm(rs[i + reps * L - 1].timestamp)}`,
            claims: rs.slice(i + L, i + reps * L).map((r) => ({
              owner: `round:${r.roundIndex}`,
              want: r.contextSize,
              cap: r.contextSize,
              billedOn: r.roundIndex,
              ...(pricer.roundRatesByIndex(r.roundIndex) ?? {}),
            })),
          });
          i += reps * L;
        } else {
          i += 1;
        }
      }
      if (hit) break;
    }

    // probe with the same result: same call key re-run, identical first+last
    // line — the loop re-asked its question without learning anything
    const byKey = new Map<
      string,
      ({
        id: string;
        sig: string;
        ts: Date;
        tok: number;
        billedOn?: number;
      } & TokenRates)[]
    >();
    for (const r of rs) {
      for (const c of r.calls) {
        if (!c.sig || MUTATING_TOOLS.has(c.toolName)) continue;
        const list = byKey.get(c.key);
        const entry = {
          id: c.id,
          sig: c.sig,
          ts: r.timestamp,
          tok: c.tok,
          ...(pricer.resultRates(r.timestamp.getTime()) ?? {}),
          billedOn: pricer.resultBillingRound(r.timestamp.getTime()),
        };
        if (list) list.push(entry);
        else byKey.set(c.key, [entry]);
      }
    }
    for (const [key, list] of byKey) {
      if (list.length < 2) continue;
      let best = { len: 1, start: 0, end: 0 };
      let run = 1;
      for (let j = 1; j < list.length; j++) {
        run = list[j].sig && list[j].sig === list[j - 1].sig ? run + 1 : 1;
        if (run > best.len) best = { len: run, start: j - run + 1, end: j };
      }
      if (best.len < 2) continue;
      const repeats = list.slice(best.start + 1, best.end + 1);
      findings.push({
        type: 'probe_no_progress',
        kind: 'waste',
        severity: 'medium',
        tokensWasted: repeats.reduce((s, e) => s + e.tok, 0),
        turnIndex,
        basis: 'estimated',
        summary: `probe no progress: ${short(key, 60)} — same result x${best.len}: ${short(list[best.start].sig, 70)}`,
        claims: repeats.map((e) => ({
          owner: `result:${e.id}`,
          want: e.tok,
          cap: e.tok,
          billedOn: e.billedOn,
          usdRate: e.usdRate,
          inputEqRate: e.inputEqRate,
        })),
      });
    }
  }
  return findings;
}

export type TurnVerdict = 'cycle-churning' | 'cycle-progressing' | 'long-turn' | 'normal';

/** «Цикл или длинный ход?» — the deep-dive verdict, pure function of findings
 * + round stats. Churning beats progressing: same-result probes mean parts of
 * the cycle stopped converging even if the motif is legitimate work. */
export function turnVerdict(
  findings: Finding[],
  rounds: number,
  activeMinutes: number
): TurnVerdict {
  const types = new Set(findings.map((f) => f.type));
  if (types.has('probe_no_progress')) return 'cycle-churning';
  if (types.has('cycle_motif')) return 'cycle-progressing';
  // ponytail: 30 rounds is a working guess; activeMinutes reuses the long-turn knob
  if (rounds >= 30 || activeMinutes >= WASTE_THRESHOLDS.longTurnActiveMinutes) return 'long-turn';
  return 'normal';
}

// =============================================================================
// CLI plumbing
// =============================================================================

interface CliOpts {
  sessionPath?: string;
  projectArg?: string;
  useLast: boolean;
  lastDays?: number;
  rounds: number;
  subagentMinMinutes: number;
  minSeverity: 'low' | 'medium' | 'high';
  json: boolean;
  breakdown: boolean;
  noCost: boolean;
  since?: Date;
  until?: Date;
  turn?: number;
  error?: string;
}

export function parseArgs(argv: string[]): CliOpts {
  const opts: CliOpts = {
    useLast: false,
    rounds: 20,
    subagentMinMinutes: 5,
    minSeverity: 'low',
    json: false,
    breakdown: false,
    noCost: false,
  };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    const { value, next } = takeFlagValue(argv, i);
    if (a === '--project') {
      opts.projectArg = value;
      i = next;
      continue;
    }
    if (a === '--rounds') {
      opts.rounds = parseInt(value, 10) || 20;
      i = next;
      continue;
    }
    if (a === '--turn') {
      opts.turn = parseInt(value, 10) || undefined;
      i = next;
      continue;
    }
    if (a === '--subagent-min-minutes') {
      opts.subagentMinMinutes = parseInt(value, 10) || 5;
      i = next;
      continue;
    }
    if (a === '--min-severity') {
      opts.minSeverity = value === 'medium' || value === 'high' ? value : 'low';
      i = next;
      continue;
    }
    if (a === '--since' || a === '--until') {
      const d = parseDayBound(value, a === '--until');
      if (!d) opts.error = `invalid ${a} date (expected YYYY-MM-DD or YYYYMMDD): '${value}'`;
      else if (a === '--since') opts.since = d;
      else opts.until = d;
      i = next;
      continue;
    }
    // numeric --last N = ccusage-style day window; bare --last keeps its older
    // meaning here: pick the newest session file of --project
    if (a === '--last') {
      if (/^[1-9]\d*$/.test(value)) {
        opts.lastDays = parseInt(value, 10);
        opts.since = lastDaysSince(opts.lastDays);
        i = next;
      } else {
        // bare --last, or a token that is not --last's value (e.g. a positional
        // path) — do not swallow it
        opts.useLast = true;
        i += 1;
      }
      continue;
    }
    if (a === '--breakdown') {
      opts.breakdown = true;
      i += 1;
      continue;
    }
    if (a === '--no-cost') {
      opts.noCost = true;
      i += 1;
      continue;
    }
    if (a === '--json') {
      opts.json = true;
      i += 1;
      continue;
    }
    if (!a.startsWith('--')) opts.sessionPath = a;
    i += 1;
  }
  return opts;
}

export function pickNewestSessionFile(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  let newest: { file: string; mtime: number } | null = null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.jsonl') || e.name.startsWith('agent-')) continue;
    const file = path.join(dir, e.name);
    let mtime: number;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue; // vanished between readdir and stat
    }
    if (!newest || mtime > newest.mtime) newest = { file, mtime };
  }
  return newest?.file ?? null;
}

export function resolveProjectDir(arg: string): string {
  const projectsRoot = getProjectsBasePath();
  // already encoded (full path or bare name) → use under the projects root
  if (path.basename(arg).startsWith('-')) {
    return path.isAbsolute(arg) ? arg : path.join(projectsRoot, arg);
  }
  // plain filesystem path of a project → its encoded sessions dir
  return path.join(projectsRoot, encodePath(path.resolve(arg)));
}

export function splitSessionPath(file: string): { projectId: string; sessionId: string } {
  const rel = path.relative(getProjectsBasePath(), path.resolve(file));
  const [projectId, sessionId] = rel.split(path.sep);
  return { projectId, sessionId: sessionId ? extractSessionId(sessionId) : '' };
}

async function resolveSubagentsFor(
  projectId: string,
  sessionId: string,
  messages: ParsedMessage[]
): Promise<Process[]> {
  const scanner = new ProjectScanner();
  const resolver = new SubagentResolver(scanner);
  return resolver.resolveSubagents(projectId, sessionId, getTaskCalls(messages), messages);
}

// =============================================================================
// Output
// =============================================================================

export const pad = (s: string, n: number): string =>
  s.length >= n ? s : s + ' '.repeat(n - s.length);
export const padL = (s: string, n: number): string =>
  s.length >= n ? s : ' '.repeat(n - s.length) + s;
const fmt = (n: number): string => formatTokensDetailed(n);
const hhmm = (d: Date): string =>
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
export const dur = (ms: number): string =>
  `${Math.floor(ms / 3600000)}h ${String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')}m`;

const VERDICT_LABEL: Record<TurnVerdict, string> = {
  'cycle-churning':
    'ЦИКЛ С ВРАЩЕНИЕМ — участки цикла крутятся без продвижения (проба возвращает тот же результат)',
  'cycle-progressing': 'ЦИКЛ С ПРОДВИЖЕНИЕМ — diagnose-fix-verify, витки отвечают на вопросы',
  'long-turn': 'ДЛИННЫЙ ХОД — много работы, повторяющихся последовательностей нет',
  normal: 'ОБЫЧНЫЙ ХОД',
};

function printTurnDeepDive(
  ledger: SessionLedger,
  findings: Finding[],
  messages: ParsedMessage[],
  turnNo: number,
  opts: CliOpts
): void {
  const turn = ledger.turns.find((t) => t.index === turnNo);
  if (!turn) {
    console.error(`no turn #${turnNo} (session has ${ledger.turns.length})`);
    process.exitCode = 1;
    return;
  }
  const rs = ledger.rounds.filter((r) => r.turnIndex === turnNo);
  const tf = findings.filter((f) => f.turnIndex === turnNo);
  const user = (() => {
    let n = 0;
    for (const m of messages) {
      if (m.isCompactSummary) continue; // same numbering as buildLedger
      if (
        (isParsedUserChunkMessage(m) || isParsedTeammateRelayMessage(m)) &&
        !m.isSidechain &&
        ++n === turnNo
      )
        return m;
    }
    return null;
  })();
  const preview = user
    ? short(typeof user.content === 'string' ? user.content : JSON.stringify(user.content), 110)
    : '(no user text)';
  const first = rs[0];
  const last = rs[rs.length - 1];
  const span = first ? last.timestamp.getTime() - turn.start.getTime() : 0;
  const verdict = turnVerdict(tf, rs.length, turn.activeMinutes);

  console.log(`=== TURN ${turnNo} ===`);
  console.log(`user  : ${preview}`);
  console.log(
    `span  : ${dur(span)} wall, active ${Math.round(turn.activeMinutes)}m, ${rs.length} rounds, ${rs.reduce((s, r) => s + r.tools.length, 0)} tool calls`
  );
  if (first && last) {
    console.log(
      `ctx   : ${fmt(first.contextSize)} → ${fmt(last.contextSize)} (+${fmt(last.contextSize - first.contextSize)})`
    );
  }
  console.log(`verdict: ${VERDICT_LABEL[verdict]}`);
  console.log('findings:');
  if (tf.length === 0) {
    console.log('  (none)');
  }
  for (const f of tf) {
    console.log(`  [${f.severity}] ${f.type}: ${f.summary}`);
  }
  console.log(`rounds (last ${Math.min(opts.rounds, rs.length)} of ${rs.length}):`);
  for (const r of rs.slice(-opts.rounds)) {
    console.log(
      `  ${padL(String(r.index), 4)} ${pad(hhmm(r.timestamp), 6)} ${padL(fmt(r.contextSize), 9)} ${padL((r.contextDelta >= 0 ? '+' : '') + fmt(r.contextDelta), 9)}  ${short(r.tools.join(','), 48)}`
    );
  }
}

function printReport(
  file: string,
  ledger: SessionLedger,
  findings: Finding[],
  subagents: Process[],
  opts: CliOpts
): void {
  const t = ledger.totals;
  const activeTurns = new Set(ledger.rounds.map((r) => r.turnIndex)).size;
  console.log('=== SESSION ===');
  console.log('file :', path.basename(file));
  console.log(
    `turns: ${activeTurns}  rounds: ${ledger.rounds.length}  active: ${dur(ledger.activeMinutes * 60000)} (wall ${dur(ledger.durationMs)})`
  );
  console.log('models:', ledger.models.join(', ') || 'n/a');
  console.log('billing:', ledger.billing);
  if (t.noUsageRounds > 0) {
    console.log(
      `⚠ ${t.noUsageRounds} rounds have no usage stats — root cause under investigation (#14)`
    );
  }
  if (t.retryCopies > 0) {
    console.log(`ℹ ${t.retryCopies} router-retry copies detected (sums untouched — #15)`);
  }
  if (t.longestTurn) {
    console.log(
      `longest turn: #${t.longestTurn.turn} (active ${Math.round(t.longestTurn.activeMinutes)}m, ${t.longestTurn.rounds} rounds)`
    );
  }
  if (t.costUsd !== undefined && !opts.noCost) {
    const partial = t.costPartial ? ' (partial — unpriced models excluded)' : '';
    console.log('est. cost: $' + t.costUsd.toFixed(2) + partial);
    // #84: the session's one waste number — non-overlapping by allocation,
    // observations excluded by kind
    const wt = sessionWasteTotals(findings, ledger);
    let wasteLine = `waste (non-overlapping): ${fmt(wt.tokensWasted)} tok`;
    if (wt.wasteShare !== undefined) {
      const partialW = wt.wasteUsdPartial ? ' (partial — unpriced waste excluded)' : '';
      wasteLine += `  ~$${wt.wastedUsd!.toFixed(4)} of $${t.costUsd.toFixed(2)} (${(wt.wasteShare * 100).toFixed(1)}%)${partialW}`;
    }
    console.log(wasteLine);
  }
  console.log();
  console.log('=== TOKENS (billed) ===');
  console.log(`input (uncached)     : ${fmt(t.inputTokens)}`);
  console.log(
    `cache_read (reread)  : ${fmt(t.cacheReadTokens)}  <- whole context re-read EVERY round`
  );
  console.log(`cache_write (new)    : ${fmt(t.cacheCreationTokens)}`);
  console.log(`output               : ${fmt(t.outputTokens)}`);
  console.log(`thinking (billed est.) : ~${fmt(t.thinkingTokens)}`);
  console.log(`TOTAL                : ${fmt(t.billedTokens)}`);
  console.log(`reread share         : ${Math.round(t.rereadShare * 100)}%`);
  console.log();
  if (opts.breakdown) {
    const rows = breakdownFromRounds(ledger.rounds);
    console.log('=== BY MODEL ===');
    console.log(
      `${pad('model', 28)} ${padL('in', 8)} ${padL('cr', 8)} ${padL('cw', 8)} ${padL('out', 8)} ${padL('total', 9)}${opts.noCost ? '' : padL('cost', 10)}`
    );
    for (const b of rows) {
      const cost =
        opts.noCost || b.costUsd === undefined ? '' : padL('$' + b.costUsd.toFixed(2), 10);
      console.log(
        `${pad(short(b.model, 28), 28)} ${padL(fmt(b.inputTokens), 8)} ${padL(fmt(b.cacheReadTokens), 8)} ${padL(fmt(b.cacheCreationTokens), 8)} ${padL(fmt(b.outputTokens), 8)} ${padL(fmt(b.billedTokens), 9)}${cost}`
      );
    }
    console.log();
  }
  console.log('=== BY TURN ===');
  console.log(
    `${pad('#', 3)} ${pad('time', 6)} ${padL('dur', 5)} ${padL('context', 9)} ${padL('reread', 9)} ${padL('new', 8)} ${padL('out', 7)} ${pad('think%', 7)}  tools`
  );
  const byTurn = roundsByTurn(ledger.rounds);
  for (const turn of ledger.turns) {
    const rs = byTurn.get(turn.index) ?? [];
    if (rs.length === 0) continue; // trailing user msg / empty implicit turn
    const ctx = rs.filter((r) => r.contextSize > 0).at(-1)?.contextSize ?? 0; // ghosts (#14) don't hide the real context
    const reread = rs.reduce((s, r) => s + r.cacheReadTokens, 0);
    const fresh = rs.reduce((s, r) => s + r.inputTokens + r.cacheCreationTokens, 0);
    const out = rs.reduce((s, r) => s + r.outputTokens, 0);
    const think = rs.reduce((s, r) => s + r.thinkingTokens, 0);
    const genTotal = think + out;
    const thinkPct = genTotal > 0 ? Math.round((think / genTotal) * 100) : 0;
    const toolCounts = countTools(rs);
    const tools = [...toolCounts].map(([n, c]) => `${n} x${c}`).join(', ');
    console.log(
      `${pad(String(turn.index), 3)} ${pad(hhmm(turn.start), 6)} ${padL(Math.round(turn.activeMinutes) + 'm', 5)} ${padL(fmt(ctx), 9)} ${padL(fmt(reread), 9)} ${padL(fmt(fresh), 8)} ${padL(fmt(out), 7)} ${pad(thinkPct + '%', 7)}  ${short(tools, 60)}`
    );
  }
  console.log();
  console.log(`=== ROUNDS (last ${opts.rounds}) ===`);
  console.log(
    `${pad('#', 4)} ${pad('time', 6)} ${padL('context', 9)} ${padL('delta', 9)} ${padL('in', 7)} ${padL('cr', 8)} ${padL('cw', 6)} ${padL('out', 6)}  model`
  );
  for (const r of ledger.rounds.slice(-opts.rounds)) {
    console.log(
      `${pad(String(r.index), 4)} ${pad(hhmm(r.timestamp), 6)} ${padL(fmt(r.contextSize), 9)} ${padL((r.contextDelta >= 0 ? '+' : '') + fmt(r.contextDelta), 9)} ${padL(fmt(r.inputTokens), 7)} ${padL(fmt(r.cacheReadTokens), 8)} ${padL(fmt(r.cacheCreationTokens), 6)} ${padL(fmt(r.outputTokens), 6)}  ${short(r.model, 28)}`
    );
  }
  console.log();

  if (subagents.length > 0) {
    console.log('=== SUBAGENTS ===');
    for (const s of subagents) {
      const slow = s.durationMs > opts.subagentMinMinutes * 60000;
      const flag = slow ? `  !SLOW >${opts.subagentMinMinutes}min` : '';
      const ongoing = s.isOngoing ? ' (ongoing)' : '';
      console.log(
        `${pad(short(s.description ?? s.subagentType ?? s.id, 52), 52)} ${pad(s.subagentType ?? '', 10)} ${padL(dur(s.durationMs), 8)}${flag}${ongoing}  ~${formatTokensCompact(s.metrics?.totalTokens ?? 0)} tok`
      );
    }
    console.log();
  }

  const severityRank = { low: 0, medium: 1, high: 2 } as const;
  const visible = findings.filter(
    (f) => severityRank[f.severity] >= severityRank[opts.minSeverity]
  );
  console.log('=== FINDINGS ===');
  if (visible.length === 0) {
    console.log('(none — clean session)');
  } else {
    for (const f of visible) {
      const turnTag = f.turnIndex === undefined ? '' : ', turn ' + String(f.turnIndex);
      const usdTag =
        !opts.noCost && f.wastedUsd !== undefined ? ` ~$${f.wastedUsd.toFixed(4)}` : '';
      const estTag = f.basis === 'estimated' ? ' (est)' : '';
      console.log(`[${f.type}${turnTag}]${usdTag}${estTag} ${f.summary}`);
    }
  }
  console.log();
  console.log(
    'note: this is observation, not prevention — add deny rules for culprit commands in Claude Code settings.'
  );
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  if (wantsHelp(raw)) {
    console.log(
      [
        'usage: session-audit <file.jsonl> | --project <dir|encoded> --last [N] [flags]',
        '',
        'flags:',
        '  --rounds N                rounds table length (default 20)',
        '  --turn N                  deep-dive into turn N: verdict «цикл или длинный ход», findings, rounds',
        '  --subagent-min-minutes N  slow-subagent threshold in minutes (default 5)',
        '  --min-severity S          low | medium | high (default low = all)',
        '  --breakdown               per-model token/cost breakdown',
        '  --since DATE              only activity on/after this date (YYYY-MM-DD or YYYYMMDD)',
        '  --until DATE              only activity on/before this date',
        '  --last [N]                no value: analyze newest session of --project;',
        '                            N: only activity of the last N calendar days',
        '  --no-cost                 omit cost estimates',
        '  --json                    machine-readable output',
      ].join('\n')
    );
    return;
  }
  const opts = parseArgs(raw);
  if (opts.error) {
    console.error(opts.error);
    process.exitCode = 1;
    return;
  }

  let sessionFile = opts.sessionPath ? path.resolve(opts.sessionPath) : null;
  if (!sessionFile && opts.projectArg) {
    if (!opts.useLast && opts.lastDays === undefined) {
      console.error('--project requires --last (bare, or with a day count: --last N)');
      process.exitCode = 1;
      return;
    }
    const dir = resolveProjectDir(opts.projectArg);
    if (!fs.existsSync(dir)) {
      console.error(`project dir not found: ${dir}`);
      process.exitCode = 1;
      return;
    }
    sessionFile = pickNewestSessionFile(dir);
    if (!sessionFile) {
      console.error(`no .jsonl sessions found in ${dir}`);
      process.exitCode = 1;
      return;
    }
  }
  if (!sessionFile || !fs.existsSync(sessionFile)) {
    console.error('usage: session-audit <file.jsonl>  |  session-audit --project <dir> --last');
    process.exitCode = 1;
    return;
  }

  const { projectId, sessionId } = splitSessionPath(sessionFile);
  const messages = await parseJsonlFile(sessionFile);
  const ledger = filterLedgerByDate(buildLedger(messages), opts.since, opts.until);
  const findings = computeFindings(messages, ledger, opts.since, opts.until);
  if (opts.turn) {
    printTurnDeepDive(ledger, findings, messages, opts.turn, opts);
    return;
  }

  let subagents: Process[] = [];
  try {
    subagents = await resolveSubagentsFor(projectId, sessionId, messages);
  } catch (err) {
    console.error(`(subagent resolution unavailable: ${String(err)})`);
  }
  // under --since/--until keep only subagents whose [startTime, endTime]
  // overlaps the same window as the ledger and findings
  if (opts.since || opts.until) {
    subagents = subagents.filter((s) => {
      if (opts.since && s.endTime < opts.since) return false;
      if (opts.until && s.startTime > opts.until) return false;
      return true;
    });
  }

  if (opts.json) {
    // Process carries the full parsed transcript — strip it for the JSON dump
    const subagentSummaries = subagents.map((p) => ({
      id: p.id,
      description: p.description,
      subagentType: p.subagentType,
      durationMs: p.durationMs,
      totalTokens: p.metrics?.totalTokens ?? 0,
      isOngoing: p.isOngoing,
    }));
    // --no-cost: drop cost fields without mutating the live ledger
    const totalsOut = { ...ledger.totals };
    if (opts.noCost) {
      delete totalsOut.costUsd;
      delete totalsOut.costPartial;
    }
    const ledgerOut = opts.noCost ? { ...ledger, totals: totalsOut } : ledger;
    const breakdown = opts.breakdown ? breakdownFromRounds(ledger.rounds, !opts.noCost) : undefined;
    // --no-cost is "no cost figures at all": findings' dollar fields go too
    const findingsOut = opts.noCost
      ? findings.map(({ wastedUsd: _usd, tokensWastedInputEq: _eq, ...f }) => f)
      : findings;
    // #84 session waste — observations excluded, allocation-guaranteed
    // non-overlap; --no-cost keeps tokens only
    const wasteOut = sessionWasteTotals(findings, ledger);
    const wasteBlock = opts.noCost ? { tokensWasted: wasteOut.tokensWasted } : wasteOut;
    console.log(
      JSON.stringify(
        {
          file: sessionFile,
          projectId,
          sessionId,
          ledger: ledgerOut,
          findings: findingsOut,
          waste: wasteBlock,
          subagents: subagentSummaries,
          ...(breakdown ? { breakdown } : {}),
        },
        null,
        2
      )
    );
    return;
  }
  printReport(sessionFile, ledger, findings, subagents, opts);
}

// run only when executed directly: sessionInventory imports this module for
// helpers, vitest imports it for the pure functions — neither may trigger main
if (isDirectRun(import.meta.url)) {
  void main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
