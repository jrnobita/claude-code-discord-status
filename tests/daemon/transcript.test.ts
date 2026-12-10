import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  TranscriptReader,
  isAllowedTranscriptPath,
  scanSubagents,
  subagentDirFor,
} from '../../src/daemon/transcript.js';

const line = (obj: unknown) => JSON.stringify(obj) + '\n';

function bgToolUse(id: string, name: string, description: string) {
  return line({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [{ type: 'tool_use', id, name, input: { description, run_in_background: true } }],
    },
  });
}

function notification(toolUseId: string, status: string) {
  return line({
    type: 'user',
    message: {
      content: `<task-notification>\n<task-id>x</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n</task-notification>`,
    },
  });
}

describe('TranscriptReader', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'presence-transcript-'));
    path = join(dir, 'session-1.jsonl');
    writeFileSync(path, '');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function planCall(name: string, input: Record<string, unknown>): string {
    return line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: `t${Math.random()}`, name, input }] },
    });
  }

  it('follows the desktop app task list through items, advance, done and start', () => {
    const reader = new TranscriptReader(path);
    appendFileSync(
      path,
      planCall('mcp__ccd_turn__update_plan', {
        items: [
          { content: 'One', status: 'in_progress' },
          { content: 'Two', status: 'pending' },
          { content: 'Three', status: 'pending' },
        ],
      }),
    );
    reader.refresh();
    expect(reader.plan().map((p) => p.status)).toEqual(['in_progress', 'pending', 'pending']);

    appendFileSync(path, planCall('mcp__ccd_turn__update_plan', { advance: true }));
    reader.refresh();
    expect(reader.plan().map((p) => p.status)).toEqual(['completed', 'in_progress', 'pending']);

    appendFileSync(path, planCall('mcp__ccd_turn__update_plan', { done: [2], start: 3 }));
    reader.refresh();
    expect(reader.plan().map((p) => p.status)).toEqual(['completed', 'completed', 'in_progress']);
  });

  it('reads the CLI TodoWrite list, using the active form for the current task', () => {
    appendFileSync(
      path,
      planCall('TodoWrite', {
        todos: [
          { content: 'Run tests', activeForm: 'Running tests', status: 'in_progress' },
          { content: 'Fix lint', activeForm: 'Fixing lint', status: 'pending' },
        ],
      }),
    );
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.plan()).toEqual([
      { content: 'Running tests', status: 'in_progress' },
      { content: 'Fix lint', status: 'pending' },
    ]);
  });

  it('reads the latest custom title', () => {
    appendFileSync(path, line({ type: 'custom-title', customTitle: 'First' }));
    appendFileSync(path, line({ type: 'custom-title', customTitle: 'Second' }));
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.title).toBe('Second');
  });

  it('takes the session start time from the first timestamped entry', () => {
    appendFileSync(path, line({ type: 'custom-title', customTitle: 'No timestamp' }));
    appendFileSync(path, line({ type: 'user', timestamp: '2026-12-10T17:22:12.251Z' }));
    appendFileSync(path, line({ type: 'user', timestamp: '2026-12-10T18:00:00.000Z' }));
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.startedAt).toBe(Date.parse('2026-12-10T17:22:12.251Z'));
  });

  it('only reads new bytes on later refreshes', () => {
    appendFileSync(path, line({ type: 'custom-title', customTitle: 'First' }));
    const reader = new TranscriptReader(path);
    reader.refresh();
    appendFileSync(path, line({ type: 'custom-title', customTitle: 'Renamed' }));
    reader.refresh();
    expect(reader.title).toBe('Renamed');
  });

  it('handles a line split across refreshes', () => {
    const full = line({ type: 'custom-title', customTitle: 'Split' });
    appendFileSync(path, full.slice(0, 10));
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.title).toBeNull();
    appendFileSync(path, full.slice(10));
    reader.refresh();
    expect(reader.title).toBe('Split');
  });

  it('tracks background tasks until their notification arrives', () => {
    appendFileSync(path, bgToolUse('toolu_1', 'Bash', 'Start dev server'));
    appendFileSync(path, bgToolUse('toolu_2', 'Agent', 'Research docs'));
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.runningBackgroundTasks().map((t) => [t.label, t.kind])).toEqual([
      ['Start dev server', 'shell'],
      ['Research docs', 'agent'],
    ]);

    appendFileSync(path, notification('toolu_2', 'completed'));
    reader.refresh();
    expect(reader.runningBackgroundTasks().map((t) => t.id)).toEqual(['toolu_1']);
  });

  it('ignores running-status notifications', () => {
    appendFileSync(path, bgToolUse('toolu_1', 'Bash', 'Watch'));
    appendFileSync(path, notification('toolu_1', 'running'));
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.runningBackgroundTasks()).toHaveLength(1);
  });

  it('drops a background shell stopped with TaskStop', () => {
    appendFileSync(path, bgToolUse('toolu_1', 'Bash', 'Dev server'));
    appendFileSync(
      path,
      line({
        type: 'user',
        toolUseResult: { backgroundTaskId: 'b123' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] },
      }),
    );
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.runningBackgroundTasks()).toHaveLength(1);

    appendFileSync(
      path,
      line({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_9', name: 'TaskStop', input: { task_id: 'b123' } },
          ],
        },
      }),
    );
    reader.refresh();
    expect(reader.runningBackgroundTasks()).toHaveLength(0);
  });

  it('counts tokens per entry and tracks context, including compactions', () => {
    const usage = (id: string, prompt: number, out: number, sidechain = false) =>
      line({
        type: 'assistant',
        isSidechain: sidechain,
        message: {
          id,
          usage: { input_tokens: prompt, cache_read_input_tokens: 0, output_tokens: out },
        },
      });
    appendFileSync(path, usage('m1', 1000, 50));
    appendFileSync(path, usage('m1', 1000, 50)); // streamed reply: counted again, like /stats
    appendFileSync(path, usage('m2', 2000, 70));
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.tokenStats()).toEqual({
      tokens: 4170,
      context: 2000,
      compactions: 0,
      compactedTokens: 0,
    });

    appendFileSync(
      path,
      line({
        type: 'system',
        subtype: 'compact_boundary',
        compactMetadata: { preTokens: 2000, postTokens: 300, cumulativeDroppedTokens: 1700 },
      }),
    );
    reader.refresh();
    expect(reader.tokenStats()).toMatchObject({
      context: 300,
      compactions: 1,
      compactedTokens: 1700,
    });
  });

  it('adds subagent tokens to the session total', () => {
    const sub = join(dir, 'session-1', 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, 'agent-x.jsonl'),
      line({
        type: 'assistant',
        message: { id: 's1', usage: { input_tokens: 400, output_tokens: 5 } },
      }),
    );
    const reader = new TranscriptReader(path);
    reader.refresh();
    expect(reader.tokenStats().tokens).toBe(405);
  });

  it('survives a missing file', () => {
    const reader = new TranscriptReader(join(dir, 'nope.jsonl'));
    expect(() => reader.refresh()).not.toThrow();
    expect(reader.title).toBeNull();
  });
});

describe('scanSubagents', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'presence-subagents-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists unfinished, recently touched subagents', () => {
    writeFileSync(
      join(dir, 'agent-a.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'Explore repo', toolUseId: 't1' }),
    );
    writeFileSync(
      join(dir, 'agent-b.meta.json'),
      JSON.stringify({ description: 'Done one', finished: true }),
    );
    writeFileSync(join(dir, 'agent-c.meta.json'), JSON.stringify({ agentType: 'web-fetch' }));

    const running = scanSubagents(dir);
    expect(running.map((r) => r.label).sort()).toEqual(['Explore repo', 'web-fetch']);
    expect(running.find((r) => r.label === 'Explore repo')?.id).toBe('t1');
  });

  it('skips unfinished subagents that have gone quiet', () => {
    const meta = join(dir, 'agent-old.meta.json');
    writeFileSync(meta, JSON.stringify({ description: 'Crashed' }));
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(meta, old, old);
    expect(scanSubagents(dir)).toEqual([]);
  });

  it('returns nothing when the directory does not exist', () => {
    expect(scanSubagents(join(dir, 'missing'))).toEqual([]);
  });

  it('derives the subagent directory from the transcript path', () => {
    expect(subagentDirFor('/p/proj/abc.jsonl')).toBe(join('/p/proj', 'abc', 'subagents'));
    mkdirSync(join(dir, 'abc', 'subagents'), { recursive: true });
  });
});

describe('isAllowedTranscriptPath', () => {
  it('accepts .jsonl files inside the home directory', () => {
    expect(isAllowedTranscriptPath('/home/u/.claude/projects/p/s.jsonl', '/home/u')).toBe(true);
  });

  it('rejects other files and paths outside home', () => {
    expect(isAllowedTranscriptPath('/home/u/.ssh/id_rsa', '/home/u')).toBe(false);
    expect(isAllowedTranscriptPath('/etc/x.jsonl', '/home/u')).toBe(false);
    expect(isAllowedTranscriptPath('/home/u/../other/x.jsonl', '/home/u')).toBe(false);
  });
});
