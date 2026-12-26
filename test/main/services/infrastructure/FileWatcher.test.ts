import { EventEmitter } from 'events';
import type * as FsType from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@shared/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(),
    watch: vi.fn(),
    // Stash the real existsSync so tests can delegate to it for real file I/O
    __realExistsSync: actual.existsSync,
  };
});

vi.mock('../../../../src/main/services/error/ErrorDetector', () => ({
  errorDetector: {
    detectErrors: vi.fn().mockResolvedValue([]),
  },
}));

// Mutable so loop-detection tests can flip notifications.loopDetection.enabled
const mockConfig = vi.hoisted(() => ({
  notifications: {
    includeSubagentErrors: true,
    triggers: [] as never[],
    loopDetection: { enabled: false, cycleThreshold: 3 },
    turnBudget: { enabled: false, maxInputTokensPerTurn: 0 },
    silenceDetection: { enabled: false, silenceMinutes: 60 },
  },
}));

vi.mock('../../../../src/main/services/infrastructure/ConfigManager', () => ({
  ConfigManager: {
    getInstance: () => ({
      getConfig: () => mockConfig,
    }),
  },
}));

vi.mock('../../../../src/main/services/discovery/ProjectPathResolver', () => ({
  projectPathResolver: {
    invalidateProject: vi.fn(),
  },
}));

import * as fs from 'fs';

import { errorDetector } from '../../../../src/main/services/error/ErrorDetector';
import { DataCache } from '../../../../src/main/services/infrastructure/DataCache';
import { FileWatcher } from '../../../../src/main/services/infrastructure/FileWatcher';

function createFakeWatcher(): FsType.FSWatcher {
  const emitter = new EventEmitter() as EventEmitter & { close: () => void };
  emitter.close = vi.fn(() => {
    emitter.emit('close');
  });
  return emitter as unknown as FsType.FSWatcher;
}

/** Make existsSync delegate to the real implementation (needed for tests with real temp files) */
function useRealExistsSync() {
  const realFn = (fs as unknown as { __realExistsSync: typeof fs.existsSync }).__realExistsSync;
  vi.mocked(fs.existsSync).mockImplementation((p) => realFn(p));
}

function createMockNotificationManager() {
  return {
    addError: vi.fn().mockResolvedValue(null),
  } as unknown as Parameters<FileWatcher['setNotificationManager']>[0];
}

/** Cursor path for startup catch-up scan tests — temp, never the real ~/.claude */
const CURSOR_PATH = path.join(os.tmpdir(), 'filewatcher-test-catchup-cursor.json');

/** Standard watcher: real temp cursor path injected via the setter */
function makeWatcher(
  dataCache: DataCache,
  projectsPath: string,
  todosPath: string,
  cursorPath: string = CURSOR_PATH
): FileWatcher {
  const watcher = new FileWatcher(dataCache, projectsPath, todosPath);
  watcher.setCatchupCursorPath(cursorPath);
  return watcher;
}

/** Helper to write a valid JSONL line */
function jsonlLine(uuid: string, text: string): string {
  return (
    JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: '2026-01-01T00:00:00.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
      },
    }) + '\n'
  );
}

/** Assistant JSONL line carrying one Read tool_use — identical calls key as one loop */
function toolUseLine(uuid: string, toolUseId: string, inputTokens?: number): string {
  return (
    JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/tmp/loop-project',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: '/x/f' } }],
        ...(inputTokens === undefined
          ? {}
          : {
              usage: {
                input_tokens: inputTokens,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 0,
              },
            }),
      },
    }) + '\n'
  );
}

describe('FileWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockConfig.notifications.loopDetection.enabled = false;
    fs.rmSync(CURSOR_PATH, { force: true });
  });

  it('retries and starts watchers when directories appear later', () => {
    const dataCache = new DataCache(50, 10, false);
    let dirsAvailable = false;

    const existsSyncMock = vi.mocked(fs.existsSync);
    existsSyncMock.mockImplementation((targetPath) => {
      if (targetPath === '/tmp/projects' || targetPath === '/tmp/todos') {
        return dirsAvailable;
      }
      return false;
    });

    const watchMock = vi.mocked(fs.watch);
    watchMock.mockImplementation(() => createFakeWatcher());

    const watcher = makeWatcher(dataCache, '/tmp/projects', '/tmp/todos');
    watcher.start();

    expect(watchMock).toHaveBeenCalledTimes(0);

    dirsAvailable = true;
    vi.advanceTimersByTime(2000);

    expect(watchMock).toHaveBeenCalledTimes(2);
    watcher.stop();
  });

  it('recovers from watcher errors by re-registering affected watcher', () => {
    const dataCache = new DataCache(50, 10, false);
    const projectWatcher = createFakeWatcher();
    const todoWatcher = createFakeWatcher();
    const replacementProjectWatcher = createFakeWatcher();

    const existsSyncMock = vi.mocked(fs.existsSync);
    existsSyncMock.mockImplementation((targetPath) => {
      return targetPath === '/tmp/projects' || targetPath === '/tmp/todos';
    });

    const watchMock = vi.mocked(fs.watch);
    watchMock
      .mockImplementationOnce(() => projectWatcher)
      .mockImplementationOnce(() => todoWatcher)
      .mockImplementationOnce(() => replacementProjectWatcher);

    const watcher = makeWatcher(dataCache, '/tmp/projects', '/tmp/todos');
    watcher.start();
    expect(watchMock).toHaveBeenCalledTimes(2);

    (projectWatcher as unknown as EventEmitter).emit('error', new Error('watch failed'));
    vi.advanceTimersByTime(2000);

    expect(watchMock).toHaveBeenCalledTimes(3);
    watcher.stop();
  });

  it('keeps append offset pinned for partial trailing lines until completed', async () => {
    vi.useRealTimers();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-'));
    const filePath = path.join(tempDir, 'session.jsonl');
    const firstLine = jsonlLine('a1', 'hi');
    fs.writeFileSync(filePath, firstLine, 'utf8');

    const dataCache = new DataCache(50, 10, false);
    const watcher = makeWatcher(dataCache, '/tmp/projects', '/tmp/todos');

    const firstPass = await (
      watcher as unknown as {
        parseAppendedMessages: (
          targetPath: string,
          startOffset: number
        ) => Promise<{ parsedLineCount: number; consumedBytes: number }>;
      }
    ).parseAppendedMessages(filePath, 0);
    expect(firstPass.parsedLineCount).toBe(1);
    expect(firstPass.consumedBytes).toBe(Buffer.byteLength(firstLine, 'utf8'));

    const partialSuffix =
      '{"type":"assistant","uuid":"a2","timestamp":"2026-01-01T00:00:01.000Z","message":{"role":"assistant","content":[{"type":"text","text":"partial"';
    fs.appendFileSync(filePath, partialSuffix, 'utf8');

    const partialPass = await (
      watcher as unknown as {
        parseAppendedMessages: (
          targetPath: string,
          startOffset: number
        ) => Promise<{ parsedLineCount: number; consumedBytes: number }>;
      }
    ).parseAppendedMessages(filePath, firstPass.consumedBytes);
    expect(partialPass.parsedLineCount).toBe(0);
    expect(partialPass.consumedBytes).toBe(0);

    const completion = '}]}}\n';
    fs.appendFileSync(filePath, completion, 'utf8');

    const completedPass = await (
      watcher as unknown as {
        parseAppendedMessages: (
          targetPath: string,
          startOffset: number
        ) => Promise<{ parsedLineCount: number; consumedBytes: number }>;
      }
    ).parseAppendedMessages(filePath, firstPass.consumedBytes);
    expect(completedPass.parsedLineCount).toBe(1);
    expect(completedPass.consumedBytes).toBeGreaterThan(0);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // Catch-Up Scan Tests
  // ===========================================================================

  describe('catch-up scan', () => {
    it('detects file growth missed by fs.watch', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-catchup-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const line1 = jsonlLine('u1', 'hello');
      fs.writeFileSync(filePath, line1, 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      // Simulate having previously processed the file by directly setting tracking state
      const watcherAny = watcher as unknown as {
        lastProcessedLineCount: Map<string, number>;
        lastProcessedSize: Map<string, number>;
        activeSessionFiles: Map<string, { projectId: string; sessionId: string }>;
        runCatchUpScan: () => Promise<void>;
      };
      const initialSize = fs.statSync(filePath).size;
      watcherAny.lastProcessedLineCount.set(filePath, 1);
      watcherAny.lastProcessedSize.set(filePath, initialSize);
      watcherAny.activeSessionFiles.set(filePath, {
        projectId: 'test-project',
        sessionId: 'session-1',
      });

      // Append new data WITHOUT triggering fs.watch (simulating a missed event)
      const line2 = jsonlLine('u2', 'world');
      fs.appendFileSync(filePath, line2, 'utf8');

      // Run catch-up scan manually
      await watcherAny.runCatchUpScan();

      // The error detector should have been called with the new message
      expect(errorDetector.detectErrors).toHaveBeenCalled();
      const calls = vi.mocked(errorDetector.detectErrors).mock.calls;
      const lastCall = calls[calls.length - 1];
      expect(lastCall[1]).toBe('session-1');
      expect(lastCall[2]).toBe('test-project');

      // Verify tracking state was updated
      expect(watcherAny.lastProcessedLineCount.get(filePath)).toBe(2);
      expect(watcherAny.lastProcessedSize.get(filePath)).toBeGreaterThan(initialSize);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('baselines a discovered file silently: old loops never ring', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-discover-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'new-project');
      fs.mkdirSync(projectDir, { recursive: true });

      // history already contains a full loop (3 identical calls)
      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(
        filePath,
        toolUseLine('a1', 't1') + toolUseLine('a2', 't2') + toolUseLine('a3', 't3'),
        'utf8'
      );
      const sizeAtDiscovery = fs.statSync(filePath).size;

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const watcherAny = watcher as unknown as {
        lastProcessedLineCount: Map<string, number>;
        lastProcessedSize: Map<string, number>;
        runCatchUpScan: () => Promise<void>;
      };

      // fs.watch never fired for this file (mocked watch is silent) — catch-up
      // must discover it, but its history predates the watcher: silent baseline
      await watcherAny.runCatchUpScan();

      expect(errorDetector.detectErrors).not.toHaveBeenCalled();
      expect(notificationManager.addError).not.toHaveBeenCalled();
      expect(watcherAny.lastProcessedSize.get(filePath)).toBe(sizeAtDiscovery);
      expect(watcherAny.activeSessionFiles.has(filePath)).toBe(true);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('rings for a loop that develops after discovery', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-grow-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'new-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'hello'), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const watcherAny = watcher as unknown as {
        runCatchUpScan: () => Promise<void>;
      };

      // discovery baselines the file silently
      mockConfig.notifications.loopDetection.enabled = true;
      await watcherAny.runCatchUpScan();
      expect(errorDetector.detectErrors).not.toHaveBeenCalled();

      // now a NEW loop develops (3 identical calls appended post-discovery)
      fs.appendFileSync(
        filePath,
        toolUseLine('a4', 't4', 500_000) +
          toolUseLine('a5', 't5', 500_000) +
          toolUseLine('a6', 't6', 500_000),
        'utf8'
      );
      await watcherAny.runCatchUpScan();

      expect(errorDetector.detectErrors).toHaveBeenCalled();
      expect(notificationManager.addError).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'loop' })
      );

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('skips files with no size change', async () => {
      vi.useRealTimers();
      useRealExistsSync();

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-noop-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const line1 = jsonlLine('u1', 'hello');
      fs.writeFileSync(filePath, line1, 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const watcherAny = watcher as unknown as {
        lastProcessedLineCount: Map<string, number>;
        lastProcessedSize: Map<string, number>;
        activeSessionFiles: Map<string, { projectId: string; sessionId: string }>;
        runCatchUpScan: () => Promise<void>;
      };
      const currentSize = fs.statSync(filePath).size;
      watcherAny.lastProcessedLineCount.set(filePath, 1);
      watcherAny.lastProcessedSize.set(filePath, currentSize);
      watcherAny.activeSessionFiles.set(filePath, {
        projectId: 'test-project',
        sessionId: 'session-1',
      });

      vi.mocked(errorDetector.detectErrors).mockClear();

      // Run catch-up scan without any file changes
      await watcherAny.runCatchUpScan();

      // Error detector should NOT have been called since file hasn't changed
      expect(errorDetector.detectErrors).not.toHaveBeenCalled();

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('removes stale files older than 1 hour from active tracking', async () => {
      vi.useRealTimers();
      useRealExistsSync();

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-stale-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'old-session.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'old'), 'utf8');

      // Set file mtime to 2 hours ago
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(filePath, twoHoursAgo, twoHoursAgo);

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const watcherAny = watcher as unknown as {
        activeSessionFiles: Map<string, { projectId: string; sessionId: string }>;
        lastProcessedSize: Map<string, number>;
        runCatchUpScan: () => Promise<void>;
      };
      watcherAny.activeSessionFiles.set(filePath, {
        projectId: 'test-project',
        sessionId: 'old-session',
      });
      watcherAny.lastProcessedSize.set(filePath, 0);

      await watcherAny.runCatchUpScan();

      // Stale file should be removed from active tracking
      expect(watcherAny.activeSessionFiles.has(filePath)).toBe(false);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('handles deleted files gracefully during catch-up scan', async () => {
      vi.useRealTimers();

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, '/tmp/projects', '/tmp/todos');
      watcher.setNotificationManager(notificationManager);

      const filePath = '/tmp/projects/test-project/nonexistent.jsonl';

      const watcherAny = watcher as unknown as {
        activeSessionFiles: Map<string, { projectId: string; sessionId: string }>;
        lastProcessedSize: Map<string, number>;
        lastProcessedLineCount: Map<string, number>;
        runCatchUpScan: () => Promise<void>;
      };
      watcherAny.activeSessionFiles.set(filePath, {
        projectId: 'test-project',
        sessionId: 'nonexistent',
      });
      watcherAny.lastProcessedSize.set(filePath, 100);
      watcherAny.lastProcessedLineCount.set(filePath, 5);

      // Should not throw
      await watcherAny.runCatchUpScan();

      // Deleted file should be cleaned up
      expect(watcherAny.activeSessionFiles.has(filePath)).toBe(false);
      expect(watcherAny.lastProcessedSize.has(filePath)).toBe(false);
      expect(watcherAny.lastProcessedLineCount.has(filePath)).toBe(false);

      watcher.stop();
    });
  });

  // ===========================================================================
  // Concurrency Guard Tests
  // ===========================================================================

  describe('concurrency guard', () => {
    it('prevents concurrent processing of the same file', async () => {
      vi.useRealTimers();
      useRealExistsSync();

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-concurrent-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'hello'), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      // Make detectErrors slow to simulate long processing
      let detectResolve: () => void;
      const detectPromise = new Promise<void>((resolve) => {
        detectResolve = resolve;
      });
      vi.mocked(errorDetector.detectErrors).mockImplementation(
        () =>
          new Promise((resolve) => {
            detectPromise.then(() => resolve([]));
          })
      );

      const watcherAny = watcher as unknown as {
        detectErrorsInSessionFile: (
          projectId: string,
          sessionId: string,
          filePath: string
        ) => Promise<void>;
        processingInProgress: Set<string>;
        pendingReprocess: Set<string>;
      };

      // Start first call (will block on detectErrors)
      const first = watcherAny.detectErrorsInSessionFile('test-project', 'session-1', filePath);

      // Wait a tick so the first call enters the processing block and reaches detectErrors
      await new Promise((r) => setTimeout(r, 50));

      // Verify the file is marked as processing
      expect(watcherAny.processingInProgress.has(filePath)).toBe(true);

      // Second call should be deferred (returns immediately)
      const second = watcherAny.detectErrorsInSessionFile('test-project', 'session-1', filePath);
      await second;

      // Verify pending reprocess was set
      expect(watcherAny.pendingReprocess.has(filePath)).toBe(true);

      // Resolve the slow detectErrors
      detectResolve!();
      await first;

      // After first completes, pending reprocess triggers a re-run
      // Wait for the re-run to complete
      await new Promise((r) => setTimeout(r, 100));

      // pendingReprocess should be cleared after reprocessing
      expect(watcherAny.pendingReprocess.has(filePath)).toBe(false);
      expect(watcherAny.processingInProgress.has(filePath)).toBe(false);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  });

  // ===========================================================================
  // Fallback Size Tracking Tests
  // ===========================================================================

  describe('lastProcessedSize in fallback path', () => {
    it('re-stats file after full parse to capture concurrent writes', async () => {
      vi.useRealTimers();
      useRealExistsSync();

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-size-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const line1 = jsonlLine('u1', 'hello');
      fs.writeFileSync(filePath, line1, 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const watcherAny = watcher as unknown as {
        detectErrorsInSessionFile: (
          projectId: string,
          sessionId: string,
          filePath: string
        ) => Promise<void>;
        lastProcessedSize: Map<string, number>;
        lastProcessedLineCount: Map<string, number>;
      };

      // First call - fallback path (no lastProcessedLineCount)
      await watcherAny.detectErrorsInSessionFile('test-project', 'session-1', filePath);

      // The lastProcessedSize should match the actual file size on disk
      const actualSize = fs.statSync(filePath).size;
      expect(watcherAny.lastProcessedSize.get(filePath)).toBe(actualSize);
      expect(watcherAny.lastProcessedLineCount.get(filePath)).toBe(1);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  });

  // ===========================================================================
  // Loop Detection Wiring
  // ===========================================================================

  describe('loop detection wiring', () => {
    it('emits exactly one synthetic DetectedError at threshold from an incremental append', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = true;
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-loop-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'hello'), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const run = (): Promise<void> =>
        (
          watcher as unknown as {
            detectErrorsInSessionFile: (p: string, s: string, f: string) => Promise<void>;
          }
        ).detectErrorsInSessionFile('test-project', 'session-1', filePath);

      // First read establishes the baseline — whole-file replay must not feed the detector
      await run();
      expect(notificationManager.addError).not.toHaveBeenCalled();

      // Incremental append of 3 identical Read calls (threshold 3) -> one incident
      fs.appendFileSync(
        filePath,
        toolUseLine('a1', 't1', 500_000) +
          toolUseLine('a2', 't2', 500_000) +
          toolUseLine('a3', 't3', 500_000),
        'utf8'
      );
      await run();

      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const loopError = vi.mocked(notificationManager.addError).mock.calls[0][0];
      expect(loopError.source).toBe('loop');
      expect(loopError.triggerName).toBe('Loop detected');
      expect(loopError.toolUseId).toBe('t3');
      expect(loopError.message).toContain('Read|/x/f ×3 · 1.5M — possible stuck loop');
      // pre-batch base (1 seed line) + batchIndex 2 + 1
      expect(loopError.lineNumber).toBe(4);
      expect(loopError.sessionId).toBe('session-1');
      expect(loopError.projectId).toBe('test-project');

      // Counts 4 and 5 stay below the doubling bar — quiet
      fs.appendFileSync(filePath, toolUseLine('a4', 't4') + toolUseLine('a5', 't5'), 'utf8');
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(1);

      // A new turn with distinct calls re-reading a large window is cost evidence only.
      fs.appendFileSync(
        filePath,
        jsonlLine('u2', 'continue') +
          [6, 7, 8, 9]
            .map((i) =>
              toolUseLine(`a${i}`, `t${i}`, 500_000 + i * 100).replace('/x/f', `/x/f${i}`)
            )
            .join(''),
        'utf8'
      );
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(2);
      expect(vi.mocked(notificationManager.addError).mock.calls[1][0]).toMatchObject({
        source: 'low_growth',
        triggerName: 'Low context growth',
        message: expect.stringContaining('progress unknown'),
        toolUseId: undefined,
      });

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('suppresses synthetic alerts below 1M billed tokens as dust', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = true;
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-loop-dust-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'hello'), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const run = (): Promise<void> =>
        (
          watcher as unknown as {
            detectErrorsInSessionFile: (p: string, s: string, f: string) => Promise<void>;
          }
        ).detectErrorsInSessionFile('test-project', 'session-1', filePath);

      await run(); // baseline

      // threshold-crossing loop, but no usage in fixture → 0 billed tokens → dust
      fs.appendFileSync(
        filePath,
        toolUseLine('a1', 't1') + toolUseLine('a2', 't2') + toolUseLine('a3', 't3'),
        'utf8'
      );
      await run();
      expect(notificationManager.addError).not.toHaveBeenCalled();

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('never fires for agent files or subagent calls', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = true;
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-loop-agent-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const runWith = (file: string, subagentId?: string): Promise<void> =>
        (
          watcher as unknown as {
            detectErrorsInSessionFile: (
              p: string,
              s: string,
              f: string,
              sub?: string
            ) => Promise<void>;
          }
        ).detectErrorsInSessionFile('test-project', 'session-1', file, subagentId);

      const seedAndLoop = (file: string): void => {
        fs.writeFileSync(file, jsonlLine('u1', 'hello'), 'utf8');
        fs.appendFileSync(
          file,
          toolUseLine('a1', 't1') + toolUseLine('a2', 't2') + toolUseLine('a3', 't3'),
          'utf8'
        );
      };

      // Subagent-annotated file: baseline first, then an incremental append
      // of 3 identical calls that would fire if the subagentId gate leaked
      const agentPath = path.join(projectDir, 'session-1', 'subagents', 'agent-abc.jsonl');
      fs.mkdirSync(path.dirname(agentPath), { recursive: true });
      seedAndLoop(agentPath);
      await runWith(agentPath, 'abc');
      fs.appendFileSync(
        agentPath,
        toolUseLine('a4', 't4') + toolUseLine('a5', 't5') + toolUseLine('a6', 't6'),
        'utf8'
      );
      await runWith(agentPath, 'abc');
      expect(notificationManager.addError).not.toHaveBeenCalled();

      // agent- named file arriving without subagentId: basename guard
      const agentNamedPath = path.join(projectDir, 'agent-xyz.jsonl');
      seedAndLoop(agentNamedPath);
      await runWith(agentNamedPath);
      fs.appendFileSync(
        agentNamedPath,
        toolUseLine('a4', 't4') + toolUseLine('a5', 't5') + toolUseLine('a6', 't6'),
        'utf8'
      );
      await runWith(agentNamedPath);
      expect(notificationManager.addError).not.toHaveBeenCalled();

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('resets on truncation/rewrite: no phantom count, a fresh run notifies again', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = true;
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-loop-reset-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const seed = jsonlLine('u1', 'hello');
      fs.writeFileSync(filePath, seed, 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const run = (): Promise<void> =>
        (
          watcher as unknown as {
            detectErrorsInSessionFile: (p: string, s: string, f: string) => Promise<void>;
          }
        ).detectErrorsInSessionFile('test-project', 'session-1', filePath);

      await run(); // baseline

      fs.appendFileSync(
        filePath,
        toolUseLine('a1', 't1', 500_000) +
          toolUseLine('a2', 't2', 500_000) +
          toolUseLine('a3', 't3', 500_000),
        'utf8'
      );
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(1);

      // Truncate back to the seed: fallback path resets detector state, no new incident
      fs.writeFileSync(filePath, seed, 'utf8');
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(1);

      // Re-append the same loop with fresh ids: a fresh run notifies again, not ×6
      fs.appendFileSync(
        filePath,
        toolUseLine('b1', 'u1', 500_000) +
          toolUseLine('b2', 'u2', 500_000) +
          toolUseLine('b3', 'u3', 500_000),
        'utf8'
      );
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(2);
      expect(vi.mocked(notificationManager.addError).mock.calls[1][0].message).toContain('×3');

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('emits one Turn budget notification when the turn crosses the configured budget', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-budget-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'test-project');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'hello'), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const run = (): Promise<void> =>
        (
          watcher as unknown as {
            detectErrorsInSessionFile: (p: string, s: string, f: string) => Promise<void>;
          }
        ).detectErrorsInSessionFile('test-project', 'session-1', filePath);

      await run(); // baseline — silent

      // two 6M rounds cross the 10M budget inside this batch
      fs.appendFileSync(
        filePath,
        toolUseLine('a1', 't1', 6_000_000) + toolUseLine('a2', 't2', 6_000_000),
        'utf8'
      );
      await run();

      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const budgetError = vi.mocked(notificationManager.addError).mock.calls[0][0];
      expect(budgetError.source).toBe('turn_budget');
      expect(budgetError.triggerName).toBe('Turn budget');
      // the printed time is the segment start in the runner's local zone —
      // pin the key (phase + hh:mm format), not a TZ-specific wall clock
      expect(budgetError.message).toMatch(
        /Turn budget · phase 1 \(\d{2}:\d{2}\) · 12\.0M at crossing \/ 10\.0M/
      );
      // the bell reports the spend at the crossing, not the turn's final sum —
      // the wording must say so or it reads as a mismatch against the panel
      expect(budgetError.message).toContain('at crossing');
      expect(budgetError.toolUseId).toBe('t2');
      expect(budgetError.sessionId).toBe('session-1');

      // the hook keeps denying on every call — the bell stays quiet
      fs.appendFileSync(filePath, toolUseLine('a3', 't3', 6_000_000), 'utf8');
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(1);

      // a new user turn resets the bucket and can fire again
      const boundaryLine =
        JSON.stringify({
          type: 'user',
          uuid: 'u-boundary',
          isMeta: false,
          message: { role: 'user', content: 'next turn' },
        }) + '\n';
      fs.appendFileSync(filePath, boundaryLine + toolUseLine('a4', 't4', 12_000_000), 'utf8');
      await run();
      expect(notificationManager.addError).toHaveBeenCalledTimes(2);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
      mockConfig.notifications.turnBudget = { enabled: false, maxInputTokensPerTurn: 0 };
    });
  });

  // ===========================================================================
  // Timer Lifecycle Tests
  // ===========================================================================

  describe('timer lifecycle', () => {
    it('starts catch-up timer on start() and clears on stop()', () => {
      const dataCache = new DataCache(50, 10, false);

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.watch).mockImplementation(() => createFakeWatcher());

      const watcher = makeWatcher(dataCache, '/tmp/projects', '/tmp/todos');

      const watcherAny = watcher as unknown as {
        catchUpTimer: NodeJS.Timeout | null;
      };

      expect(watcherAny.catchUpTimer).toBeNull();

      watcher.start();
      expect(watcherAny.catchUpTimer).not.toBeNull();

      watcher.stop();
      expect(watcherAny.catchUpTimer).toBeNull();
    });

    it('clears all tracking state on stop()', () => {
      const dataCache = new DataCache(50, 10, false);

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.watch).mockImplementation(() => createFakeWatcher());

      const watcher = makeWatcher(dataCache, '/tmp/projects', '/tmp/todos');

      const watcherAny = watcher as unknown as {
        activeSessionFiles: Map<string, unknown>;
        processingInProgress: Set<string>;
        pendingReprocess: Set<string>;
      };

      watcher.start();

      // Add some tracking state
      watcherAny.activeSessionFiles.set('/tmp/file.jsonl', {
        projectId: 'p',
        sessionId: 's',
      });
      watcherAny.processingInProgress.add('/tmp/file.jsonl');
      watcherAny.pendingReprocess.add('/tmp/file.jsonl');

      watcher.stop();

      expect(watcherAny.activeSessionFiles.size).toBe(0);
      expect(watcherAny.processingInProgress.size).toBe(0);
      expect(watcherAny.pendingReprocess.size).toBe(0);
    });
  });

  // ===========================================================================
  // Startup Catch-Up Scan
  // ===========================================================================

  describe('startup catch-up scan', () => {
    /** Assistant JSONL line with explicit timestamp and optional usage */
    const toolUseLineAt = (
      uuid: string,
      toolUseId: string,
      inputTokens: number,
      timestamp: string
    ): string =>
      JSON.stringify({
        type: 'assistant',
        uuid,
        timestamp,
        cwd: '/tmp/loop-project',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-5',
          content: [
            { type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: '/x/f' } },
          ],
          usage: {
            input_tokens: inputTokens,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 0,
            service_tier: 'standard',
          },
        },
      }) + '\n';

    /** Real-user JSONL line (turn boundary) */
    const userLine = (uuid: string, timestamp: string): string =>
      JSON.stringify({
        type: 'user',
        uuid,
        timestamp,
        isMeta: false,
        message: { role: 'user', content: 'go' },
      }) + '\n';

    afterEach(() => {
      mockConfig.notifications.turnBudget = { enabled: false, maxInputTokensPerTurn: 0 };
    });

    it('first run without cursor: baselines silently and writes cursor', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-startup-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      // even a budget-crossing history must stay silent on first run
      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(
        filePath,
        userLine('u1', '2026-01-01T00:00:00.000Z') +
          toolUseLineAt('a1', 't1', 6_000_000, '2026-01-01T00:00:01.000Z') +
          toolUseLineAt('a2', 't2', 6_000_000, '2026-01-01T01:00:00.000Z'),
        'utf8'
      );

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const cursorPath = path.join(tempDir, 'cursor.json');
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'), cursorPath);
      watcher.setNotificationManager(notificationManager);

      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();

      expect(notificationManager.addError).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(cursorPath, 'utf8')).scannedUntil).toBeGreaterThan(0);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('fires one silent turn_budget notification for a crossing that happened while the app was closed', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-startup-budget-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const now = Date.now();
      const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();

      // one turn: 6M + 6M rounds cross the 10M budget, everything after the cursor
      fs.writeFileSync(
        filePath,
        userLine('u1', iso(30)) +
          toolUseLineAt('a1', 't1', 6_000_000, iso(20)) +
          toolUseLineAt('a2', 't2', 6_000_000, iso(10)),
        'utf8'
      );

      // cursor set to 1 hour ago — the crossing is "offline"
      fs.writeFileSync(CURSOR_PATH, JSON.stringify({ scannedUntil: now - 60 * 60_000 }), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();

      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const [error, opts] = vi.mocked(notificationManager.addError).mock.calls[0];
      expect(error.source).toBe('turn_budget');
      expect(error.triggerName).toBe('Turn budget');
      expect(error.message).toMatch(
        /Turn budget · phase 1 \(\d{2}:\d{2}\) · 12\.0M at crossing \/ 10\.0M/
      );
      expect(opts).toEqual({ silent: true });

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('backfills a turn_budget crossing in the heal band just behind the cursor', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-startup-heal-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const now = Date.now();
      const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();

      // turn fully inside the heal band (cursor 60m ago, band reaches to 120m):
      // the crossing happened while the app was open but was missed live —
      // the startup replay must heal it instead of trusting the cursor
      fs.writeFileSync(
        filePath,
        userLine('u1', iso(120)) +
          toolUseLineAt('a1', 't1', 6_000_000, iso(115)) +
          toolUseLineAt('a2', 't2', 6_000_000, iso(105)),
        'utf8'
      );

      fs.writeFileSync(CURSOR_PATH, JSON.stringify({ scannedUntil: now - 60 * 60_000 }), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();

      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const [error, opts] = vi.mocked(notificationManager.addError).mock.calls[0];
      expect(error.source).toBe('turn_budget');
      expect(opts).toEqual({ silent: true });

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('stays silent for crossings older than the heal window', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-startup-ancient-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const now = Date.now();
      const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();

      // whole turn 4–5h ago, cursor 1h ago, heal band reaches to 2h ago —
      // the crossing predates the band and stays dropped
      fs.writeFileSync(
        filePath,
        userLine('u1', iso(300)) +
          toolUseLineAt('a1', 't1', 6_000_000, iso(290)) +
          toolUseLineAt('a2', 't2', 6_000_000, iso(280)),
        'utf8'
      );

      fs.writeFileSync(CURSOR_PATH, JSON.stringify({ scannedUntil: now - 60 * 60_000 }), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();

      expect(notificationManager.addError).not.toHaveBeenCalled();

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('counts the full turn straddling the cursor — crossing while closed still rings', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-startup-straddle-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const now = Date.now();
      const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();

      // turn opened 90 min ago, 7M re-read before the cursor (60 min ago),
      // 6M more while the app was closed → 13M ≥ 10M only in full accounting
      fs.writeFileSync(
        filePath,
        userLine('u1', iso(90)) +
          toolUseLineAt('a1', 't1', 7_000_000, iso(70)) +
          toolUseLineAt('a2', 't2', 6_000_000, iso(5)),
        'utf8'
      );
      fs.writeFileSync(CURSOR_PATH, JSON.stringify({ scannedUntil: now - 60 * 60_000 }), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();

      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const [error] = vi.mocked(notificationManager.addError).mock.calls[0];
      expect(error.message).toMatch(
        /Turn budget · phase 1 \(\d{2}:\d{2}\) · 13\.0M at crossing \/ 10\.0M/
      );

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('reports every crossing in the window, not only the first', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-startup-multi-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const now = Date.now();
      const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();
      // two separate turns, each crossing after the cursor
      fs.writeFileSync(
        filePath,
        userLine('u1', iso(40)) +
          toolUseLineAt('a1', 't1', 12_000_000, iso(35)) +
          userLine('u2', iso(30)) +
          toolUseLineAt('a2', 't2', 12_000_000, iso(25)),
        'utf8'
      );

      fs.writeFileSync(CURSOR_PATH, JSON.stringify({ scannedUntil: now - 60 * 60_000 }), 'utf8');

      const dataCache = new DataCache(60, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();

      expect(notificationManager.addError).toHaveBeenCalledTimes(2);

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('seeds the live bucket with the in-progress turn — live and replay cross at the same point', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      mockConfig.notifications.loopDetection.enabled = false;
      mockConfig.notifications.turnBudget = { enabled: true, maxInputTokensPerTurn: 10_000_000 };
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-budget-seed-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'proj');
      fs.mkdirSync(projectDir, { recursive: true });

      const filePath = path.join(projectDir, 'session-1.jsonl');
      const now = Date.now();
      const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();

      // turn in progress at discovery: 6M already spent pre-launch
      fs.writeFileSync(
        filePath,
        userLine('u1', iso(30)) + toolUseLineAt('a1', 't1', 6_000_000, iso(5)),
        'utf8'
      );
      fs.writeFileSync(CURSOR_PATH, JSON.stringify({ scannedUntil: now - 60 * 60_000 }), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const live = (): Promise<void> =>
        (
          watcher as unknown as {
            detectErrorsInSessionFile: (p: string, s: string, f: string) => Promise<void>;
          }
        ).detectErrorsInSessionFile('proj', 'session-1', filePath);

      await live(); // discovery — bucket seeded with the 6M spent pre-launch, silent

      // +6M crosses: the bell must count the FULL turn (12M), not post-launch only
      fs.appendFileSync(filePath, toolUseLineAt('a2', 't2', 6_000_000, iso(1)), 'utf8');
      await live();

      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const [liveError] = vi.mocked(notificationManager.addError).mock.calls[0];
      expect(liveError.toolUseId).toBe('t2');
      expect(liveError.message).toContain('12.0M at crossing');

      // the startup replay derives the SAME crossing from the same turn —
      // equal toolUseId is what keeps the heal window free of double bells
      await (
        watcher as unknown as { runStartupCatchUpScan: () => Promise<void> }
      ).runStartupCatchUpScan();
      expect(notificationManager.addError).toHaveBeenCalledTimes(2);
      const [replayError, replayOpts] = vi.mocked(notificationManager.addError).mock.calls[1];
      expect(replayError.toolUseId).toBe('t2');
      expect(replayOpts).toEqual({ silent: true });

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
      mockConfig.notifications.turnBudget = { enabled: false, maxInputTokensPerTurn: 0 };
    });
  });

  describe('silence detection wiring', () => {
    afterEach(() => {
      mockConfig.notifications.silenceDetection = { enabled: false, silenceMinutes: 60 };
    });

    it('rings once after the silence threshold, re-arms on resume', async () => {
      vi.useRealTimers();
      useRealExistsSync();
      vi.mocked(errorDetector.detectErrors).mockResolvedValue([]);
      mockConfig.notifications.silenceDetection = { enabled: true, silenceMinutes: 60 };

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filewatcher-silence-'));
      const projectsDir = path.join(tempDir, 'projects');
      const projectDir = path.join(projectsDir, 'quiet-project');
      fs.mkdirSync(projectDir, { recursive: true });
      const filePath = path.join(projectDir, 'session-1.jsonl');
      fs.writeFileSync(filePath, jsonlLine('u1', 'hello'), 'utf8');

      const dataCache = new DataCache(50, 10, false);
      const notificationManager = createMockNotificationManager();
      const watcher = makeWatcher(dataCache, projectsDir, path.join(tempDir, 'todos'));
      watcher.setNotificationManager(notificationManager);

      const watcherAny = watcher as unknown as {
        lastProcessedLineCount: Map<string, number>;
        lastProcessedSize: Map<string, number>;
        activeSessionFiles: Map<string, { projectId: string; sessionId: string }>;
        silenceSeenLive: Set<string>;
        silenceNotified: Set<string>;
        runCatchUpScan: () => Promise<void>;
      };
      watcherAny.lastProcessedLineCount.set(filePath, 1);
      watcherAny.lastProcessedSize.set(filePath, fs.statSync(filePath).size);
      watcherAny.activeSessionFiles.set(filePath, {
        projectId: 'quiet-project',
        sessionId: 'session-1',
      });

      // fresh mtime arms the file, no ring
      await watcherAny.runCatchUpScan();
      expect(watcherAny.silenceSeenLive.has(filePath)).toBe(true);
      expect(notificationManager.addError).not.toHaveBeenCalled();

      // mtime backdated past the threshold → exactly one ring
      const old = new Date(Date.now() - 90 * 60_000);
      fs.utimesSync(filePath, old, old);
      await watcherAny.runCatchUpScan();
      expect(notificationManager.addError).toHaveBeenCalledTimes(1);
      const [silenceError] = vi.mocked(notificationManager.addError).mock.calls[0];
      expect(silenceError.source).toBe('silence');
      expect(silenceError.message).toContain('90 min');

      // second tick must not double-ring
      await watcherAny.runCatchUpScan();
      expect(notificationManager.addError).toHaveBeenCalledTimes(1);

      // writes resume → re-arm, then silence again → second ring
      fs.appendFileSync(filePath, jsonlLine('u2', 'world'), 'utf8');
      await watcherAny.runCatchUpScan();
      expect(watcherAny.silenceNotified.has(filePath)).toBe(false);

      const old2 = new Date(Date.now() - 75 * 60_000);
      fs.utimesSync(filePath, old2, old2);
      await watcherAny.runCatchUpScan();
      expect(notificationManager.addError).toHaveBeenCalledTimes(2);
      const [second] = vi.mocked(notificationManager.addError).mock.calls[1];
      expect(second.message).toContain('75 min');

      watcher.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  });
});
