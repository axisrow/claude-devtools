/**
 * Cycle diagnostics — «цикл или длинный ход» verdict for a turn:
 * detectCycleFindings (cycle_motif / probe_no_progress) + turnVerdict.
 */
import { describe, expect, it } from 'vitest';

import { buildLedger, computeFindings, turnVerdict } from '../../../src/cli/analyzeSession';
import { extractToolCalls, extractToolResults } from '../../../src/main/utils/toolExtraction';
import type { ContentBlock, ParsedMessage } from '../../../src/main/types';

let seq = 0;
const base = {
  parentUuid: null,
  timestamp: new Date('2026-09-20T10:00:00Z'),
  content: '' as never,
  toolCalls: [] as never,
  toolResults: [] as never,
  isSidechain: false,
  isMeta: false,
};
const msg = (o: object): ParsedMessage => ({ uuid: `u${++seq}`, ...base, ...o }) as ParsedMessage;
const usage = (ctx: number) => ({
  input_tokens: ctx,
  output_tokens: 50,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});
/** one round = assistant msg with a single Bash call; result lands in a meta user msg */
const round = (i: number, cmd: string, result?: string): ParsedMessage[] => {
  const t = Date.parse('2026-09-20T10:00:00Z') + i * 60_000;
  const out: ParsedMessage[] = [
    msg({
      type: 'assistant',
      timestamp: new Date(t),
      model: 'm1',
      usage: usage(1000 + 100 * i),
      toolCalls: [{ id: `c${i}`, name: 'Bash', input: { command: cmd }, isTask: false }],
    }),
  ];
  if (result !== undefined) {
    out.push(
      msg({
        type: 'user',
        isMeta: true,
        timestamp: new Date(t + 30_000),
        content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: result } as never],
        toolResults: [{ toolUseId: `c${i}`, content: result, isError: false }],
      })
    );
  }
  return out;
};
const turn = (specs: { cmd: string; result?: string }[]): ParsedMessage[] => [
  msg({ type: 'user', content: 'fix it' }),
  ...specs.flatMap((s, i) => round(i, s.cmd, s.result)),
];

describe('detectCycleFindings', () => {
  it('flags a repeating sequence of distinct calls as cycle_motif', () => {
    const specs = ['edit', 'lint', 'battle'];
    const messages = turn([...specs, ...specs, ...specs]);
    const findings = computeFindings(messages, buildLedger(messages));
    const motif = findings.find((f) => f.type === 'cycle_motif');
    expect(motif).toBeDefined();
    expect(motif?.severity).toBe('medium'); // x3 — not yet high
    // Low growth alone no longer takes the motif's round claims.
    expect(motif?.tokensWasted).toBe(9300);
  });

  it('short alternating sequences stay silent', () => {
    const messages = turn([{ cmd: 'a' }, { cmd: 'b' }, { cmd: 'a' }, { cmd: 'b' }]);
    const findings = computeFindings(messages, buildLedger(messages));
    expect(findings.some((f) => f.type === 'cycle_motif')).toBe(false);
    expect(findings.some((f) => f.type === 'probe_no_progress')).toBe(false);
  });

  it('flags a probe re-run with the same result as probe_no_progress', () => {
    const messages = turn([
      { cmd: 'probe', result: 'same line' },
      { cmd: 'fix one' },
      { cmd: 'probe', result: 'same line' },
      { cmd: 'fix two' },
      { cmd: 'probe', result: 'same line' },
    ]);
    const findings = computeFindings(messages, buildLedger(messages));
    const probe = findings.find((f) => f.type === 'probe_no_progress');
    expect(probe).toBeDefined();
    expect(probe?.summary).toContain('same result x3');
    // duplicate_call claims the same re-run results first (walk order, equal
    // severity) — probe stays visible with 0
    expect(probe?.tokensWasted).toBe(0);
  });

  it('linear distinct work stays silent', () => {
    const messages = turn(
      Array.from({ length: 10 }, (_, i) => ({ cmd: `step ${i}`, result: `done ${i}` }))
    );
    const findings = computeFindings(messages, buildLedger(messages));
    expect(findings.some((f) => f.type === 'cycle_motif')).toBe(false);
    expect(findings.some((f) => f.type === 'probe_no_progress')).toBe(false);
  });
});

describe('turnVerdict', () => {
  const F = (type: string): never =>
    ({
      type,
      severity: 'medium',
      tokensWasted: 0,
      summary: '',
    }) as never;

  it('probe_no_progress dominates — cycle with churning', () => {
    expect(turnVerdict([F('cycle_motif'), F('probe_no_progress')], 40, 50)).toBe('cycle-churning');
  });

  it('motif without probe repeats — cycle with progress', () => {
    expect(turnVerdict([F('cycle_motif')], 40, 50)).toBe('cycle-progressing');
  });

  it('no cycles but heavy — long turn', () => {
    expect(turnVerdict([], 40, 50)).toBe('long-turn');
    expect(turnVerdict([], 35, 2)).toBe('long-turn');
  });

  it('light and linear — normal', () => {
    expect(turnVerdict([], 5, 2)).toBe('normal');
  });
});

describe('buildLedger turn numbering parity', () => {
  it('a compaction summary opens no turn (app numbering parity)', () => {
    const messages = [
      msg({ type: 'user', content: 'one' }),
      msg({ type: 'assistant', model: 'm1', usage: usage(100) }),
      msg({
        type: 'user',
        isMeta: false,
        isCompactSummary: true,
        content: 'This session is being continued…',
      }),
      msg({ type: 'user', content: 'two' }),
    ];
    expect(buildLedger(messages).turns).toHaveLength(2);
  });
});

describe('low growth on a large cached context (#158)', () => {
  function analyze(
    mode: 'failure' | 'work' | 'mixed' | 'changing errors' | 'repeat',
    customize?: (i: number, request: ParsedMessage, result: ParsedMessage) => void
  ) {
    const repeated = mode !== 'work' && mode !== 'mixed';
    const messages = [msg({ type: 'user', content: 'fix it' })];
    for (let i = 1; i <= (repeated ? 5 : 6); i++) {
      const [request, result] = round(
        i,
        repeated ? 'test' : `test ${i}`,
        repeated && mode !== 'changing errors' ? 'same' : `result ${i}`
      );
      request.usage = { ...usage(i * 100), cache_read_input_tokens: 500_000 };
      if (!repeated && i % 2) {
        request.toolCalls[0].name = 'Edit';
        request.toolCalls[0].input = { file_path: `file-${i}`, new_string: 'fixed' };
      }
      result.toolResults[0].isError =
        mode === 'failure' || mode === 'changing errors' || (mode === 'mixed' && i === 4);
      customize?.(i, request, result);
      messages.push(request, result);
    }
    const ledger = buildLedger(messages);
    const findings = computeFindings(messages, ledger);
    return { ledger, findings, stall: findings.find((f) => f.type === 'stall_streak') };
  }

  it.each([
    { content: '' },
    { content: '  ' },
    { content: [] },
    { content: [{ type: 'text' as const, text: '' }] },
  ])('does not confirm errors without evidence (%j)', ({ content }) => {
    const { stall } = analyze('failure', (i, _, result) => {
      result.toolResults = extractToolResults([
        { type: 'tool_result', tool_use_id: `c${i}`, is_error: true, content },
      ]);
    });
    expect(stall).toMatchObject({
      kind: 'observation',
      tokensWasted: 0,
      lowGrowth: { progress: 'unknown', rereadTokens: 2_001_400 },
    });
  });

  it.each(['missing', 'one missing', 'null', 'explicit'] as const)(
    'distinguishes unavailable arguments from explicit empty input (%s)',
    (mode) => {
      const { stall, findings } = analyze('failure', (i, request) => {
        const block = { type: 'tool_use', id: `c${i}`, name: 'Bash' };
        const missing = mode === 'missing' || (mode === 'one missing' && i === 4);
        // Incomplete JSONL can omit the required input field.
        request.toolCalls = extractToolCalls([
          (missing ? block : { ...block, input: mode === 'null' ? null : {} }) as ContentBlock,
        ]);
      });
      const explicit = mode === 'explicit';
      expect(stall).toMatchObject({
        kind: explicit ? 'waste' : 'observation',
        tokensWasted: explicit ? 2_001_400 : 0,
        lowGrowth: {
          progress: explicit ? 'repeated_failure' : 'unknown',
          confidence: explicit ? 'high' : 'low',
          rereadTokens: 2_001_400,
        },
      });
      expect(findings.map((f) => f.type)).toEqual(
        expect.arrayContaining(['loop_streak', 'probe_no_progress'])
      );
    }
  );

  it('ignores object key order in arguments and structured errors', () => {
    const { stall } = analyze('failure', (i, request, result) => {
      request.toolCalls[0].input =
        i % 2 ? { command: 'test', timeout: 10 } : { timeout: 10, command: 'test' };
      result.toolResults[0].content = [
        i % 2 ? { type: 'text', text: 'failed' } : { text: 'failed', type: 'text' },
      ];
    });
    expect(stall).toMatchObject({
      tokensWasted: 2_001_400,
      lowGrowth: { progress: 'repeated_failure' },
    });
  });

  it('preserves block order in error results', () => {
    const { stall } = analyze('failure', (i, _, result) => {
      result.toolResults[0].content = (i % 2 ? ['a', 'b'] : ['b', 'a']).map((text) => ({
        type: 'text',
        text,
      }));
    });
    expect(stall?.lowGrowth?.progress).toBe('unknown');
  });

  it('does not count reordered identical edits as distinct progress', () => {
    const { stall, findings } = analyze('repeat', (i, request) => {
      const entries = Object.entries({
        file_path: 'f',
        old_string: 'a',
        new_string: 'b',
        replace_all: false,
      });
      request.toolCalls[0].name = 'Edit';
      const offset = i % entries.length;
      request.toolCalls[0].input = Object.fromEntries([
        ...entries.slice(offset),
        ...entries.slice(0, offset),
      ]);
    });
    expect(stall?.lowGrowth?.progress).toBe('unknown');
    expect(findings.some((f) => f.type === 'loop_streak')).toBe(true);
  });

  it('keeps the measured exposure of distinct edits and checks out of waste', () => {
    const { ledger, findings, stall } = analyze('work');
    expect(ledger.totals.billedTokens).toBe(3_002_400);
    expect(stall).toMatchObject({
      kind: 'observation',
      severity: 'medium',
      tokensWasted: 0,
      lowGrowth: {
        progress: 'observed',
        confidence: 'medium',
        rounds: 5,
        durationMs: 240_000,
        rereadTokens: 2_502_000,
      },
    });
    expect(turnVerdict(findings, 6, 5)).toBe('normal');
    expect(findings.some((f) => f.type === 'loop_streak')).toBe(false);
  });

  it('keeps identical failures and their cycle evidence', () => {
    const { findings, stall } = analyze('failure');
    expect(stall).toMatchObject({
      kind: 'waste',
      tokensWasted: 2_001_400,
      lowGrowth: { progress: 'repeated_failure', confidence: 'high', durationMs: 180_000 },
    });
    expect(findings.map((f) => f.type)).toEqual(
      expect.arrayContaining(['loop_streak', 'probe_no_progress'])
    );
    expect(turnVerdict(findings, 5, 4)).toBe('cycle-churning');
  });

  it.each(['mixed', 'changing errors', 'repeat'] as const)(
    'leaves %s ambiguous for low growth',
    (mode) => {
      const { stall, findings } = analyze(mode);
      expect(stall).toMatchObject({
        kind: 'observation',
        tokensWasted: 0,
        lowGrowth: { progress: 'unknown', confidence: 'low' },
      });
      if (mode === 'repeat') {
        expect(findings.map((f) => f.type)).toEqual(
          expect.arrayContaining(['loop_streak', 'probe_no_progress'])
        );
      }
    }
  );
});
