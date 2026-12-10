import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AccountUsage, countLine, readStatsBase } from '../../src/daemon/account-usage.js';

function assistant(id: string, ts: string, usage: Record<string, number>) {
  return JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, usage } }) + '\n';
}

const U = {
  input_tokens: 1,
  output_tokens: 10,
  cache_creation_input_tokens: 100,
  cache_read_input_tokens: 1000,
};

describe('countLine', () => {
  it('counts every entry, like /stats', () => {
    const state = { offset: 0, tokens: 0 };
    const line = assistant('msg_1', '2026-12-10T10:00:00Z', U).trim();
    countLine(line, state);
    countLine(line, state); // a streamed reply is written as several entries
    expect(state.tokens).toBe(2222);
  });

  it('skips entries before the cutoff', () => {
    const state = { offset: 0, tokens: 0 };
    countLine(
      assistant('m', '2026-12-09T10:00:00Z', U).trim(),
      state,
      Date.parse('2026-12-10T00:00:00Z'),
    );
    expect(state.tokens).toBe(0);
  });

  it('ignores usage text quoted inside other entries', () => {
    const state = { offset: 0, tokens: 0 };
    const quoted = JSON.stringify({ type: 'user', message: { content: assistant('m', 'x', U) } });
    countLine(quoted, state);
    expect(state.tokens).toBe(0);
  });
});

describe('readStatsBase', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'presence-stats-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('sums modelUsage and starts counting the local day after lastComputedDate', () => {
    const path = join(dir, 'stats-cache.json');
    writeFileSync(
      path,
      JSON.stringify({
        lastComputedDate: '2026-12-09',
        modelUsage: {
          a: {
            inputTokens: 1,
            outputTokens: 2,
            cacheReadInputTokens: 3,
            cacheCreationInputTokens: 4,
          },
          b: {
            inputTokens: 10,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      }),
    );
    expect(readStatsBase(path)).toEqual({ tokens: 20, cutoff: new Date(2026, 11, 10).getTime() });
  });

  it('returns zero base without a cache', () => {
    expect(readStatsBase(join(dir, 'missing.json'))).toEqual({ tokens: 0, cutoff: 0 });
  });
});

describe('AccountUsage', () => {
  let dir: string;
  let projects: string;
  let statsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'presence-account-'));
    projects = join(dir, 'projects');
    mkdirSync(join(projects, 'p', 's1', 'subagents'), { recursive: true });
    statsPath = join(dir, 'stats-cache.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds transcript tokens after the cutoff to the /stats total, including subagents', async () => {
    writeFileSync(
      statsPath,
      JSON.stringify({
        lastComputedDate: '2026-12-09',
        modelUsage: {
          m: {
            inputTokens: 5000,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      }),
    );
    const main = join(projects, 'p', 's1.jsonl');
    writeFileSync(
      main,
      assistant('old', '2026-12-08T12:00:00', U) + assistant('new', '2026-12-10T12:00:00', U),
    );
    writeFileSync(
      join(projects, 'p', 's1', 'subagents', 'agent-a.jsonl'),
      assistant('sub', '2026-12-10T13:00:00', U),
    );

    const usage = new AccountUsage(projects, statsPath);
    expect(await usage.scan()).toBe(true);
    expect(usage.ready).toBe(true);
    expect(usage.total).toBe(5000 + 1111 * 2);

    appendFileSync(main, assistant('newer', '2026-12-10T14:00:00', U));
    expect(await usage.scan()).toBe(true);
    expect(usage.total).toBe(5000 + 1111 * 3);
  });

  it('skips files untouched since the cutoff', async () => {
    writeFileSync(statsPath, JSON.stringify({ lastComputedDate: '2026-12-09', modelUsage: {} }));
    const old = join(projects, 'p', 'old.jsonl');
    writeFileSync(old, assistant('x', '2026-12-10T12:00:00', U));
    const t = new Date(2026, 11, 1);
    utimesSync(old, t, t);
    const usage = new AccountUsage(projects, statsPath);
    await usage.scan();
    expect(usage.total).toBe(0);
  });

  it('counts everything when there is no stats cache', async () => {
    writeFileSync(join(projects, 'p', 'a.jsonl'), assistant('x', '2020-01-01T00:00:00Z', U));
    const usage = new AccountUsage(projects, statsPath);
    await usage.scan();
    expect(usage.total).toBe(1111);
  });
});
