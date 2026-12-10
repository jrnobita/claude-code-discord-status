import { describe, it, expect } from 'vitest';
import {
  describeToolStep,
  resolveLivePresence,
  runningSummary,
  formatTokens,
  currentView,
  meter,
  contextWindow,
} from '../../src/daemon/live.js';
import type { RunningItem, Session } from '../../src/shared/types.js';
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

// Views rotate on a 48s cycle: tokens [0,20s), step [20s,30s), agents [30s,38s), context [38s,48s)
const CYCLE = 48_000;
const BASE = Math.floor(NOW / CYCLE) * CYCLE;
const AT_TOKENS = BASE + 1_000;
const AT_STEP = BASE + 21_000;
const AT_AGENTS = BASE + 31_000;
const AT_CONTEXT = BASE + 39_000;
const ART =
  'https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/assets/discord/live';

describe('currentView', () => {
  it('rotates tokens → step → agents → context', () => {
    expect(currentView(AT_TOKENS)).toBe('tokens');
    expect(currentView(AT_STEP)).toBe('step');
    expect(currentView(AT_AGENTS)).toBe('agents');
    expect(currentView(AT_CONTEXT)).toBe('context');
  });
});

describe('meter', () => {
  it('fills cells by fraction', () => {
    expect(meter(0)).toBe('\u25b1'.repeat(10));
    expect(meter(0.31)).toBe('\u25b0'.repeat(3) + '\u25b1'.repeat(7));
    expect(meter(2)).toBe('\u25b0'.repeat(10));
  });

  it('assumes a 1M window once context passes 200k', () => {
    expect(contextWindow(150_000)).toBe(200_000);
    expect(contextWindow(265_000)).toBe(1_000_000);
  });
});

describe('formatTokens', () => {
  it('matches the /stats style', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(5_512)).toBe('5.5k');
    expect(formatTokens(656_000)).toBe('656.0k');
    expect(formatTokens(140_912_000)).toBe('140.9m');
    expect(formatTokens(22_930_000_000)).toBe('22.9b');
  });
});

describe('resolveLivePresence', () => {
  it('returns null with no sessions', () => {
    expect(resolveLivePresence([], NOW)).toBeNull();
  });

  it('shows the title on top and the total tokens burned below', () => {
    const activity = resolveLivePresence([makeSession()], AT_TOKENS, {
      accountTokens: 22_930_000_000,
    })!;
    expect(activity.details).toBe('Claude code Discord status');
    expect(activity.state).toBe('Total Tokens Burned: 22.9b (+10.5m)');
    expect(activity.statusDisplayType).toBe(2);
    expect(activity.name).toBe('Claude Code');
    expect(activity.smallImageKey).toBe(`${ART}/badge.webp`);
    expect(activity.buttons?.[0]?.url).toBe(
      'https://github.com/jrnobita/claude-code-discord-status',
    );
  });

  it('picks animated art for the current activity', () => {
    const coding = resolveLivePresence([makeSession({ smallImageKey: 'coding' })], AT_TOKENS)!;
    expect(coding.largeImageKey).toBe(`${ART}/coding.webp`);
    const idle = resolveLivePresence([makeSession({ status: 'idle' })], AT_TOKENS)!;
    expect(idle.largeImageKey).toBe(`${ART}/idle.webp`);
    const odd = resolveLivePresence([makeSession({ smallImageKey: 'nope' })], AT_TOKENS)!;
    expect(odd.largeImageKey).toBe(`${ART}/thinking.webp`);
  });

  it('shows running agents by name, with agents art', () => {
    const activity = resolveLivePresence(
      [makeSession({ agents: [item('a1', 'Explore repo'), item('a2', 'Review diff')] })],
      AT_AGENTS,
    )!;
    expect(activity.state).toBe('2 agents live \u203a Explore repo, Review diff');
    expect(activity.largeImageKey).toBe(`${ART}/agents.webp`);

    const none = resolveLivePresence([makeSession()], AT_AGENTS)!;
    expect(none.state).toBe('\u203a Fork the repo and clone it');
  });

  it('times the card from the session start', () => {
    const activity = resolveLivePresence([makeSession()], AT_TOKENS)!;
    expect(activity.startTimestamp).toBe(makeSession().startedAt);
  });

  it('falls back to session tokens while the all-time total is unknown', () => {
    const activity = resolveLivePresence([makeSession()], AT_TOKENS, { accountTokens: null })!;
    expect(activity.state).toBe('Tokens Burned: 10.5m this session');
  });

  it('rotates to the live step with agent and background counts', () => {
    const activity = resolveLivePresence(
      [
        makeSession({
          agents: [item('a1', 'Explore repo'), item('a2', 'Review diff')],
          backgroundTasks: [item('b1', 'npm test', 'shell')],
        }),
      ],
      AT_STEP,
    )!;
    expect(activity.state).toBe(
      '\u203a Fork the repo and clo\u2026 \u00b7 2 agents \u00b7 1 background',
    );
    expect(activity.state.length).toBeLessThanOrEqual(50);
    expect(activity.largeImageText).toBe(
      'Agents: Explore repo, Review diff \u00b7 Background: npm test',
    );
  });

  it('shortens a long step so the counts stay visible', () => {
    const activity = resolveLivePresence(
      [makeSession({ details: 'x'.repeat(100), agents: [item('a', 'A')] })],
      AT_STEP,
    )!;
    expect(activity.state.length).toBeLessThanOrEqual(50);
    expect(activity.state.endsWith('1 agent')).toBe(true);
  });

  it('rotates to context, counting what compaction dropped', () => {
    const plain = resolveLivePresence([makeSession()], AT_CONTEXT)!;
    expect(plain.state).toBe(`Context ${meter(0.265)} 27% \u00b7 265.0k`);

    const compacted = resolveLivePresence(
      [
        makeSession({
          tokenStats: {
            tokens: 1,
            context: 265_000,
            compactions: 2,
            compactedTokens: 939_000,
          },
        }),
      ],
      AT_CONTEXT,
    )!;
    expect(compacted.state).toBe(
      `Context ${meter(0.265)} 27% \u00b7 265.0k \u00b7 1.2m incl. compacted`,
    );
  });

  it('falls back to the step when a view has nothing to show', () => {
    const activity = resolveLivePresence([makeSession({ tokenStats: undefined })], AT_CONTEXT)!;
    expect(activity.state).toBe('\u203a Fork the repo and clone it');
  });

  it('falls back to the project name without a title', () => {
    const activity = resolveLivePresence([makeSession({ title: null })], AT_TOKENS)!;
    expect(activity.details).toBe('my-app');
  });

  it('shows the most recently active session and counts the others', () => {
    const older = makeSession({ sessionId: 'old', title: 'Old one', lastActivityAt: NOW - 60_000 });
    const newer = makeSession({ sessionId: 'new', title: 'New one', lastActivityAt: NOW - 1_000 });
    const activity = resolveLivePresence([older, newer], AT_STEP)!;
    expect(activity.details).toBe('New one');
    expect(activity.state).toContain('+1 session');
  });

  it('keeps fields within Discord limits', () => {
    const activity = resolveLivePresence([makeSession({ title: 'y'.repeat(300) })], AT_TOKENS)!;
    expect(activity.details.length).toBeLessThanOrEqual(128);
  });

  it('spells out every number in the small image hover text', () => {
    const activity = resolveLivePresence([makeSession()], AT_TOKENS, {
      accountTokens: 22_930_000_000,
    })!;
    expect(activity.smallImageText).toBe(
      '22.9b tokens all-time \u00b7 10.5m this session \u00b7 context 265.0k',
    );
  });

  it('shows Idle for idle sessions', () => {
    const activity = resolveLivePresence([makeSession({ status: 'idle' })], AT_STEP)!;
    expect(activity.state).toBe('\u203a Idle');
  });
});

describe('runningSummary', () => {
  it('returns null when nothing is running', () => {
    expect(runningSummary([], [])).toBeNull();
  });

  it('lists a background agent once, under Agents', () => {
    const agent = item('t1', 'Research');
    expect(runningSummary([agent], [{ ...agent }])).toBe('Agents: Research');
  });
});
