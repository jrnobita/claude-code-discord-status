import { describe, it, expect } from 'vitest';
import {
  describeToolStep,
  resolveLivePresence,
  runningSummary,
  formatTokens,
  currentView,
  listLine,
  taskLine,
} from '../../src/daemon/live.js';
import type { PlanItem, RunningItem, Session } from '../../src/shared/types.js';
import { emptyActivityCounts } from '../../src/shared/types.js';

const NOW = 1_700_000_000_000;

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 's1',
    pid: 1,
    projectPath: '/code/my-app',
    projectName: 'my-app',
    details: 'Fork the repo and clone it',
    smallImageKey: 'terminal',
    smallImageText: 'Running a command',
    startedAt: NOW - 600_000,
    lastActivityAt: NOW - 1_000,
    status: 'active',
    activityCounts: emptyActivityCounts(),
    title: 'Claude code Discord status',
    stepStartedAt: NOW - 24_000,
    agents: [],
    backgroundTasks: [],
    tokenStats: { tokens: 10_500_000, context: 265_000, compactions: 0, compactedTokens: 0 },
    ...overrides,
  };
}

function item(id: string, label: string, kind: RunningItem['kind'] = 'agent'): RunningItem {
  return { id, label, kind, startedAt: NOW - 5_000 };
}

describe('describeToolStep', () => {
  it('uses the Bash description, never the command', () => {
    const step = describeToolStep('Bash', {
      description: 'Fork the repo to your account and clone it',
      command: 'gh repo fork x --clone',
    });
    expect(step).toEqual({
      label: 'Fork the repo to your account and clone it',
      icon: 'terminal',
      iconText: 'Running a command',
    });
  });

  it('falls back to a generic label when Bash has no description', () => {
    expect(describeToolStep('Bash', { command: 'rm -rf /tmp/x' })?.label).toBe('Running a command');
  });

  it('names the file for edits, writes and reads', () => {
    expect(describeToolStep('Edit', { file_path: '/a/b/types.ts' })?.label).toBe(
      'Editing types.ts',
    );
    expect(describeToolStep('Write', { file_path: 'C:\\x\\live.ts' })?.label).toBe(
      'Writing live.ts',
    );
    expect(describeToolStep('Read', { file_path: '/a/README.md' })).toMatchObject({
      label: 'Reading README.md',
      icon: 'reading',
    });
  });

  it('describes searches', () => {
    expect(describeToolStep('Grep', { pattern: 'TODO' })?.label).toBe('Searching for "TODO"');
    expect(describeToolStep('Glob', { pattern: '**/*.ts' })?.label).toBe('Finding **/*.ts');
    expect(describeToolStep('WebSearch', { query: 'discord rpc' })?.label).toBe(
      'Searching the web for "discord rpc"',
    );
    expect(describeToolStep('WebFetch', { url: 'https://www.github.com/x' })?.label).toBe(
      'Reading github.com',
    );
  });

  it('describes foreground and background agents', () => {
    expect(describeToolStep('Agent', { description: 'Explore repo' })?.label).toBe(
      'Agent: Explore repo',
    );
    expect(
      describeToolStep('Task', { description: 'Run tests', run_in_background: true })?.label,
    ).toBe('Started agent: Run tests');
  });

  it('describes MCP tools', () => {
    expect(describeToolStep('mcp__claude-in-chrome__navigate')?.label).toBe('Browser: navigate');
    expect(describeToolStep('mcp__1a59c906-04da__create_event')?.label).toBe('Using create event');
  });

  it('returns null for bookkeeping tools', () => {
    expect(describeToolStep('ToolSearch')).toBeNull();
    expect(describeToolStep('mcp__ccd_turn__update_plan')).toBeNull();
    expect(describeToolStep('TodoWrite')).toBeNull();
  });
});

// Views rotate on a 46s cycle: task [0,12s) step [12,20) agents [20,30) processes [30,38) sessions [38,46)
const CYCLE = 46_000;
const BASE = Math.floor(NOW / CYCLE) * CYCLE;
const AT_TASK = BASE + 1_000;
const AT_STEP = BASE + 13_000;
const AT_AGENTS = BASE + 21_000;
const AT_PROCESSES = BASE + 31_000;
const AT_SESSIONS = BASE + 39_000;
const ART =
  'https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/assets/discord/live';
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

const PLAN: PlanItem[] = [
  { content: 'Read the docs', status: 'completed' },
  { content: 'Write the bridge', status: 'completed' },
  { content: 'Wire art into daemon and bridge', status: 'in_progress' },
  { content: 'Commit and push', status: 'pending' },
];

describe('currentView', () => {
  it('rotates task → step → agents → processes → sessions', () => {
    expect(currentView(AT_TASK)).toBe('task');
    expect(currentView(AT_STEP)).toBe('step');
    expect(currentView(AT_AGENTS)).toBe('agents');
    expect(currentView(AT_PROCESSES)).toBe('processes');
    expect(currentView(AT_SESSIONS)).toBe('sessions');
  });
});

describe('formatTokens', () => {
  it('matches the /stats style', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(5_512)).toBe('5.5k');
    expect(formatTokens(22_930_000_000)).toBe('22.9b');
  });
});

describe('taskLine', () => {
  it('shows the task in progress and its position', () => {
    expect(taskLine(PLAN)).toBe('Task 3/4 › Wire art into daemon and bridge');
  });

  it('falls back to the next pending task, then to all done', () => {
    const waiting = PLAN.map((p) =>
      p.status === 'in_progress' ? { ...p, status: 'pending' as const } : p,
    );
    expect(taskLine(waiting)).toBe('Task 3/4 › Wire art into daemon and bridge');
    expect(taskLine(PLAN.map((p) => ({ ...p, status: 'completed' as const })))).toBe(
      'All 4 tasks done ✓',
    );
    expect(taskLine([])).toBeNull();
  });
});

describe('listLine', () => {
  it('fits as many names as possible and counts the rest', () => {
    const names = Array.from({ length: 20 }, (_, i) => `Agent number ${i + 1}`);
    const line = listLine('20 agents', names)!;
    expect(line.startsWith('20 agents › Agent number 1, Agent number 2')).toBe(true);
    expect(line).toMatch(/ \+\d+ more$/);
    expect(bytes(line)).toBeLessThanOrEqual(126);
  });

  it('lists everything when it fits', () => {
    expect(listLine('2 agents', ['Explore', 'Review'])).toBe('2 agents › Explore, Review');
    expect(listLine('0 agents', [])).toBeNull();
  });

  it('shortens a single very long name', () => {
    const line = listLine('1 agent', ['x'.repeat(300)])!;
    expect(line.endsWith('…')).toBe(true);
    expect(bytes(line)).toBeLessThanOrEqual(126);
  });
});

describe('resolveLivePresence', () => {
  it('returns null with no sessions', () => {
    expect(resolveLivePresence([], NOW)).toBeNull();
  });

  it('shows the title on top and the current task below', () => {
    const activity = resolveLivePresence([makeSession({ plan: PLAN })], AT_TASK)!;
    expect(activity.name).toBe('Claude Code');
    expect(activity.details).toBe('Claude code Discord status');
    expect(activity.state).toBe('Task 3/4 › Wire art into daemon and bridge');
    expect(activity.statusDisplayType).toBe(2);
    expect(activity.smallImageKey).toBe(`${ART}/badge.webp`);
    expect(activity.smallImageText).toBe(
      '2/4 tasks done · next: Wire art into daemon and bridge, Commit and push',
    );
    expect(activity.buttons?.[0]?.url).toBe(
      'https://github.com/jrnobita/claude-code-discord-status',
    );
  });

  it('never shows tokens or context', () => {
    for (const at of [AT_TASK, AT_STEP, AT_AGENTS, AT_PROCESSES, AT_SESSIONS]) {
      const a = resolveLivePresence([makeSession()], at)!;
      expect(`${a.state} ${a.smallImageText} ${a.largeImageText}`).not.toMatch(/token|context/i);
    }
  });

  it('times the card from the session start', () => {
    const activity = resolveLivePresence([makeSession()], AT_TASK)!;
    expect(activity.startTimestamp).toBe(makeSession().startedAt);
  });

  it('shows the live step with agent, process and session counts', () => {
    const activity = resolveLivePresence(
      [
        makeSession({
          agents: [item('a1', 'Explore repo'), item('a2', 'Review diff')],
          backgroundTasks: [item('a1', 'Explore repo'), item('b1', 'npm test', 'shell')],
        }),
        makeSession({ sessionId: 's2', title: 'Other', lastActivityAt: NOW - 50_000 }),
      ],
      AT_STEP,
    )!;
    expect(activity.state).toBe('› Fork the repo and clone it · 2 agents · 1 process · +1 session');
    expect(activity.largeImageText).toBe('Agents: Explore repo, Review diff · Processes: npm test');
  });

  it('shows running agents by name with agents art', () => {
    const activity = resolveLivePresence(
      [makeSession({ agents: [item('a1', 'Explore repo'), item('a2', 'Review diff')] })],
      AT_AGENTS,
    )!;
    expect(activity.state).toBe('2 agents › Explore repo, Review diff');
    expect(activity.largeImageKey).toBe(`${ART}/agents.webp`);
  });

  it('shows background processes with terminal art', () => {
    const activity = resolveLivePresence(
      [
        makeSession({
          backgroundTasks: [item('b1', 'npm test', 'shell'), item('b2', 'dev server', 'shell')],
        }),
      ],
      AT_PROCESSES,
    )!;
    expect(activity.state).toBe('2 processes › npm test, dev server');
    expect(activity.largeImageKey).toBe(`${ART}/terminal.webp`);
  });

  it('lists every session, newest first', () => {
    const current = makeSession({ sessionId: 'a', title: 'Current', lastActivityAt: NOW - 1_000 });
    const b = makeSession({ sessionId: 'b', title: 'Second', lastActivityAt: NOW - 5_000 });
    const c = makeSession({ sessionId: 'c', title: 'Third', lastActivityAt: NOW - 9_000 });
    const activity = resolveLivePresence([c, current, b], AT_SESSIONS)!;
    expect(activity.details).toBe('Current');
    expect(activity.state).toBe('3 sessions › Current, Second, Third');
    expect(activity.smallImageText).toBe('Sessions: Current · Second · Third');
  });

  it('falls back to the step when a view has nothing to show', () => {
    for (const at of [AT_TASK, AT_AGENTS, AT_PROCESSES, AT_SESSIONS]) {
      expect(resolveLivePresence([makeSession()], at)!.state).toBe('› Fork the repo and clone it');
    }
  });

  it('picks animated art for the current activity', () => {
    const coding = resolveLivePresence([makeSession({ smallImageKey: 'coding' })], AT_STEP)!;
    expect(coding.largeImageKey).toBe(`${ART}/coding.webp`);
    const idle = resolveLivePresence([makeSession({ status: 'idle' })], AT_STEP)!;
    expect(idle.largeImageKey).toBe(`${ART}/idle.webp`);
    expect(idle.state).toBe('› Idle');
    const odd = resolveLivePresence([makeSession({ smallImageKey: 'nope' })], AT_STEP)!;
    expect(odd.largeImageKey).toBe(`${ART}/thinking.webp`);
  });

  it('falls back to the project name without a title', () => {
    const activity = resolveLivePresence([makeSession({ title: null })], AT_TASK)!;
    expect(activity.details).toBe('my-app');
  });

  it('keeps fields within Discord limits', () => {
    const many = Array.from({ length: 30 }, (_, i) => item(`a${i}`, `Agent with a long name ${i}`));
    const activity = resolveLivePresence(
      [makeSession({ title: 'y'.repeat(300), agents: many })],
      AT_AGENTS,
    )!;
    expect(activity.details.length).toBeLessThanOrEqual(128);
    expect(bytes(activity.state)).toBeLessThanOrEqual(128);
    expect(bytes(activity.largeImageText)).toBeLessThanOrEqual(128);
  });
});

describe('runningSummary', () => {
  it('returns null when nothing is running', () => {
    expect(runningSummary([], [])).toBeNull();
  });

  it('lists agents and processes', () => {
    expect(runningSummary([item('t1', 'Research')], [item('b', 'npm test', 'shell')])).toBe(
      'Agents: Research · Processes: npm test',
    );
  });
});
