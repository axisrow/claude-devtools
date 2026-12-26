/**
 * Wait-loop policy shared by the CLI analyzer (analyzeSession findings) and the
 * renderer's Visible Context wait-loop category (contextTracker).
 * A "quiet round" re-reads the whole window (>= CONTEXT tokens billed on the
 * input side) while producing almost nothing (<= OUTPUT tokens out).
 */

/**
 * Minimum back-to-back identical calls (bashStem(normalizeCallKey) key) before
 * a run counts as a Loop — the one gate for the renderer's Visible Context
 * loop category (contextTracker), the CLI's loop_streak finding, the
 * inventory's cycles, and the default cycleThreshold of the live bell
 * (LoopDetector), so all four surfaces flag the same runs (#96).
 *
 * Value 4, not 2 or 3: the early calls of a series are legitimate iteration
 * (Read → fix → Read) — #26's original rationale; the bell has always
 * defaulted to 4, so 4 keeps the bell unchanged while un-breaking the panel
 * (#27 regressed it to 2) and aligning the CLI (was 3).
 */
export const LOOP_MIN_STREAK = 4;

/** Minimum input-side tokens (input + cache_read + cache_creation) for a quiet round to count */
export const WAIT_TICK_CONTEXT_TOKENS = 50_000;

/** Maximum output tokens for a round to qualify as quiet */
export const WAIT_TICK_OUTPUT_TOKENS = 300;

/**
 * Minimum quiet ticks in one turn before the run is flagged a wait-loop —
 * the one gate for both the CLI findings and the renderer's Visible Context
 * category, so the panel never shows burn the CLI would not flag.
 */
export const WAIT_LOOP_MIN_TICKS = 5;

/**
 * The one quiet-tick criterion, shared verbatim by both consumers so it
 * cannot drift: a quiet round produces almost nothing out while re-reading
 * a large context AND makes no tool call at all — with a large baseline
 * context, ordinary working rounds (short tool calls) would otherwise
 * satisfy the token thresholds too.
 */
export function isQuietTick(
  billedContextTokens: number,
  outputTokens: number,
  toolCallCount: number
): boolean {
  return (
    toolCallCount === 0 &&
    billedContextTokens >= WAIT_TICK_CONTEXT_TOKENS &&
    outputTokens <= WAIT_TICK_OUTPUT_TOKENS
  );
}

/** Maximum round-to-round context growth for a round to qualify as stalled.
 * ponytail: deliberately absolute, not proportional — a growing window IS
 * work (a round adds whole tool results); the waste-injection harness pins
 * +400/round as working, and a proportional ceiling (~1% of a 50k window)
 * reclassifies exactly that as stall (#80 recall gate breaks). The band
 * "tools + tiny output + growth above the ceiling" stays a documented
 * detection gap (PR #27 review, finding 9): no consumer sees it, and the
 * signals available cannot tell it from slow real work. */
export const STALL_CONTEXT_DELTA_TOKENS = 300;

/**
 * Low-growth cost signal only, shared by all consumers (CLI findings,
 * renderer round flags, main-process bell): a stalled round MAKES a tool
 * call but the context stops growing (marker loops like `echo w/v/u` —
 * distinct args, so the repeat-key walk sees no streak) and the output is
 * tiny. Quiet ticks (isQuietTick) are the no-tool-call counterpart.
 */
export function isStalledRound(
  prevContextTokens: number,
  contextTokens: number,
  outputTokens: number,
  toolCallCount: number
): boolean {
  const delta = contextTokens - prevContextTokens;
  return (
    toolCallCount > 0 &&
    prevContextTokens > 0 && // first round / ghost baseline — nothing to compare
    delta >= 0 && // a shrinking window (compaction) is not a stall
    delta <= STALL_CONTEXT_DELTA_TOKENS &&
    outputTokens <= WAIT_TICK_OUTPUT_TOKENS
  );
}

export interface LowGrowthEvidence {
  progress: 'repeated_failure' | 'observed' | 'unknown';
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  /** Elapsed time between the first and last qualifying requests. */
  durationMs: number;
}

interface Action {
  name: string;
  input: Record<string, unknown> | undefined;
  result?: { content: string | unknown[]; isError: boolean };
}

/** JSON objects are unordered at every depth. Preserve array order and all fields. */
function evidenceKey(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort((a, b) => (a < b ? -1 : 1)) // unique keys, locale-independent order
        .map((key) => [key, record[key]])
    );
  });
}

/** Missing tool_result content parses as an empty string, not proof of the same error. */
function hasErrorDetail(content: string | unknown[]): boolean {
  if (typeof content === 'string') return content.trim().length > 0;
  return content.some((block) =>
    typeof block === 'string'
      ? block.trim().length > 0
      : block !== null &&
        typeof block === 'object' &&
        'text' in block &&
        typeof block.text === 'string' &&
        block.text.trim().length > 0
  );
}

/** Growth alone says nothing about progress. Live callers may have no results yet. */
export function assessLowGrowth(durationMs: number, rounds: Action[][] = []): LowGrowthEvidence {
  const unknown: LowGrowthEvidence = {
    progress: 'unknown',
    confidence: 'low',
    reason: 'insufficient or mixed tool evidence',
    durationMs,
  };
  if (rounds.length < LOOP_MIN_STREAK || rounds.some((calls) => !calls.length)) return unknown;
  const actions = rounds.flat();
  if (actions.some((action) => action.input === undefined)) {
    return { ...unknown, reason: 'missing tool arguments' };
  }
  // Compare full arguments and results, never a pipe stem or truncated preview.
  const keys = actions.map((a) => evidenceKey([a.name, a.input]));
  const distinct = new Set(keys).size;
  if (
    distinct === 1 &&
    actions.every((a) => a.result?.isError && hasErrorDetail(a.result.content))
  ) {
    const first = evidenceKey(actions[0].result?.content);
    if (actions.every((a) => evidenceKey(a.result?.content) === first)) {
      return {
        progress: 'repeated_failure',
        confidence: 'high',
        reason: 'same action and error result',
        durationMs,
      };
    }
  }
  // Successful polling alone does not demonstrate a change.
  if (
    distinct === actions.length &&
    actions.every((a) => a.result?.isError === false) &&
    actions.some((a) => ['Edit', 'Write', 'NotebookEdit'].includes(a.name))
  ) {
    return {
      progress: 'observed',
      confidence: 'medium',
      reason: 'distinct successful actions including a file change',
      durationMs,
    };
  }
  return unknown;
}
