import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock node:child_process and node:fs before importing hook module
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn(), pid: 12345 })),
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => '{}'),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    mkdirSync: vi.fn(),
    statSync: vi.fn(() => ({ mtimeMs: 0 })),
    openSync: vi.fn(() => 99),
  };
});

import { processHookEvent } from '../src/hook.js';

function makeInput(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    session_id: 'test-session',
    hook_event_name: 'SessionStart',
    cwd: '/tmp/project',
    ...overrides,
  });
}

describe('processHookEvent', () => {
  let fetchCalls: Array<{ url: string; body: unknown }>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchCalls = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/health')) {
        return new Response('{}', { status: 200 });
      }
      fetchCalls.push({
        url,
        body: init?.body ? JSON.parse(init.body as string) : null,
      });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('does nothing for empty input', async () => {
    await processHookEvent('');
    expect(fetchCalls).toHaveLength(0);
  });

  it('does nothing for invalid JSON', async () => {
    await processHookEvent('not json');
    expect(fetchCalls).toHaveLength(0);
  });

  it('does nothing when session_id is missing', async () => {
    await processHookEvent(JSON.stringify({ hook_event_name: 'SessionStart' }));
    expect(fetchCalls).toHaveLength(0);
  });

  it('does nothing when hook_event_name is missing', async () => {
    await processHookEvent(JSON.stringify({ session_id: 'test' }));
    expect(fetchCalls).toHaveLength(0);
  });

  it('forwards SessionStart as one event with cwd, pid and transcript path', async () => {
    await processHookEvent(
      makeInput({
        transcript_path: '/home/u/.claude/projects/p/test-session.jsonl',
        source: 'resume',
      }),
    );

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toContain('/sessions/test-session/event');
    expect(fetchCalls[0].body).toMatchObject({
      event: 'SessionStart',
      cwd: '/tmp/project',
      transcriptPath: '/home/u/.claude/projects/p/test-session.jsonl',
      source: 'resume',
      pid: process.ppid,
    });
  });

  it('forwards SessionEnd as an event', async () => {
    await processHookEvent(makeInput({ hook_event_name: 'SessionEnd' }));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toContain('/sessions/test-session/event');
    expect(fetchCalls[0].body).toMatchObject({ event: 'SessionEnd' });
  });

  it('forwards only label fields from tool_input, never the Bash command', async () => {
    await processHookEvent(
      makeInput({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: {
          command: 'export SECRET=hunter2 && deploy',
          description: 'Deploy the app',
          run_in_background: true,
          timeout: 1000,
        },
      }),
    );

    const body = fetchCalls[0].body as { toolName: string; toolInput: Record<string, unknown> };
    expect(body.toolName).toBe('Bash');
    expect(body.toolInput).toEqual({ description: 'Deploy the app', run_in_background: true });
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  it('sends toolInput null when the event has no tool input', async () => {
    await processHookEvent(makeInput({ hook_event_name: 'Stop' }));
    expect(fetchCalls[0].body).toMatchObject({ event: 'Stop', toolName: null, toolInput: null });
  });

  it('ignores session ids that are not URL-safe', async () => {
    await processHookEvent(makeInput({ session_id: '../../health' }));
    expect(fetchCalls).toHaveLength(0);
  });
});
