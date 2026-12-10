// Live feed mode: the card mirrors the session in the Claude app.
//
//   Animation history video prompt          ← details: the session's title
//   Total Tokens Burned: 22.9b (+10.5m)     ← state: all-time tokens (same as /stats)
//                                              and this session's, live. Rotates briefly to
//                                              the current step and the context size.
//   2:05:09                                 ← timer: since the session started
//
// Hovering the big image lists running agents and background tasks; hovering
// the small one spells out the token and context numbers.

import type { DiscordActivity, RunningItem, Session, TokenStats } from '../shared/types.js';
import {
  LARGE_IMAGE_TEXT,
  LIVE_ART_BASE,
  LIVE_ART_MODES,
  PROJECT_URL,
} from '../shared/constants.js';
import { getMostRecentSession } from './resolver.js';

const MAX_FIELD_LENGTH = 128;

export interface Step {
  label: string;
  icon: string;
  iconText: string;
}

/** Tools that are bookkeeping, not work worth showing — they don't replace the current step. */
const QUIET_TOOLS = new Set([
  'ToolSearch',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TaskOutput',
  'BashOutput',
  'ReadNotifications',
  'AskUserQuestion',
  'ExitPlanMode',
  'EnterPlanMode',
  'mcp__ccd_turn__update_plan',
  'mcp__ccd_session__mark_chapter',
]);

/**
 * Turn a PreToolUse event into the one-line step label shown on the card.
 * Returns null for bookkeeping tools that shouldn't replace the current step.
 *
 * Bash commands are never shown verbatim (they can contain secrets); the
 * human-written `description` is used instead.
 */
export function describeToolStep(
  toolName: string,
  input: Record<string, unknown> = {},
): Step | null {
  if (QUIET_TOOLS.has(toolName)) return null;

  const description = str(input.description);
  const file = fileName(str(input.file_path) ?? str(input.notebook_path));

  switch (toolName) {
    case 'Bash':
      return {
        label: description ?? 'Running a command',
        icon: 'terminal',
        iconText: input.run_in_background === true ? 'Background command' : 'Running a command',
      };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return {
        label: file ? `Editing ${file}` : 'Editing a file',
        icon: 'coding',
        iconText: 'Writing code',
      };
    case 'Write':
      return {
        label: file ? `Writing ${file}` : 'Writing a file',
        icon: 'coding',
        iconText: 'Writing code',
      };
    case 'Read':
      return {
        label: file ? `Reading ${file}` : 'Reading a file',
        icon: 'reading',
        iconText: 'Reading files',
      };
    case 'Grep': {
      const pattern = str(input.pattern);
      return {
        label: pattern ? `Searching for "${pattern}"` : 'Searching codebase',
        icon: 'searching',
        iconText: 'Searching',
      };
    }
    case 'Glob': {
      const pattern = str(input.pattern);
      return {
        label: pattern ? `Finding ${pattern}` : 'Finding files',
        icon: 'searching',
        iconText: 'Searching',
      };
    }
    case 'WebSearch': {
      const query = str(input.query);
      return {
        label: query ? `Searching the web for "${query}"` : 'Searching the web',
        icon: 'searching',
        iconText: 'Searching',
      };
    }
    case 'WebFetch': {
      const host = hostOf(str(input.url));
      return {
        label: host ? `Reading ${host}` : 'Reading a web page',
        icon: 'searching',
        iconText: 'Browsing',
      };
    }
    case 'Agent':
    case 'Task': {
      const what = description ?? str(input.subagent_type) ?? 'subtask';
      const bg = input.run_in_background === true;
      return {
        label: bg ? `Started agent: ${what}` : `Agent: ${what}`,
        icon: 'thinking',
        iconText: bg ? 'Background agent' : 'Running an agent',
      };
    }
    case 'Skill': {
      const skill = str(input.skill);
      return {
        label: skill ? `Using ${skill} skill` : 'Using a skill',
        icon: 'thinking',
        iconText: 'Using a skill',
      };
    }
    case 'TaskStop':
    case 'KillShell':
      return {
        label: 'Stopping a background task',
        icon: 'terminal',
        iconText: 'Running a command',
      };
  }

  if (toolName.startsWith('mcp__')) {
    return { label: describeMcpTool(toolName), icon: 'coding', iconText: 'Using a tool' };
  }

  return { label: `Using ${toolName}`, icon: 'coding', iconText: 'Working' };
}

function describeMcpTool(toolName: string): string {
  const [, server = '', ...rest] = toolName.split('__');
  const tool = rest.join(' ').replace(/[_-]+/g, ' ').trim() || 'tool';
  const s = server.toLowerCase();
  if (s.includes('chrome') || s.includes('browser')) return `Browser: ${tool}`;
  if (s.includes('computer-use')) return `Computer: ${tool}`;
  // Connector servers are often UUIDs — just show the tool name
  return `Using ${tool}`;
}

/** How long each view of the second line stays up, in ms. */
export const ROTATION = [
  { view: 'tokens', ms: 20_000 },
  { view: 'step', ms: 10_000 },
  { view: 'agents', ms: 8_000 },
  { view: 'context', ms: 10_000 },
] as const;

type View = (typeof ROTATION)[number]['view'];

export function currentView(now: number): View {
  const cycle = ROTATION.reduce((sum, r) => sum + r.ms, 0);
  let t = now % cycle;
  for (const r of ROTATION) {
    if (t < r.ms) return r.view;
    t -= r.ms;
  }
  return ROTATION[0].view;
}

export interface LiveOptions {
  /** Tokens burned across every local Claude Code session, if known */
  accountTokens?: number | null;
}

/**
 * Build the live-feed card for the most recently active session.
 *
 *   Claude Code                                  app name
 *   Animation history video prompt               details: session title
 *   Total Tokens Burned: 22.9b (+10.5m)          state: rotates tokens → step → agents → context
 *   2:05:09                                      timer: since the session started
 *
 * The large image is animated art for the current activity (agents art while the
 * agents view is up); the small one is the Claude badge.
 */
export function resolveLivePresence(
  sessions: Session[],
  now: number = Date.now(),
  options: LiveOptions = {},
): DiscordActivity | null {
  const session = getMostRecentSession(sessions);
  if (!session) return null;

  const title = session.title?.trim() || session.projectName || 'Claude Code';
  const agents = session.agents ?? [];
  const background = session.backgroundTasks ?? [];
  const stats = session.tokenStats;
  const others = sessions.length - 1;

  const lines: Record<View, string | null> = {
    step: stepLine(session, agents, background, others),
    tokens: tokensLine(stats?.tokens, options.accountTokens),
    agents: agentsLine(agents, background),
    context: contextLine(stats),
  };
  const view = currentView(now);
  const shown: View = lines[view] ? view : 'step';

  return {
    name: 'Claude Code',
    details: fit(title),
    state: lines[shown] ?? stepLine(session, agents, background, others),
    largeImageKey: artUrl(shown === 'agents' ? 'agents' : artMode(session)),
    largeImageText: runningSummary(agents, background) ?? LARGE_IMAGE_TEXT,
    smallImageKey: `${LIVE_ART_BASE}/badge.webp`,
    smallImageText:
      statsSummary(stats, options.accountTokens) ??
      (session.smallImageText ? fit(session.smallImageText) : 'Claude Code'),
    startTimestamp: Math.min(session.startedAt, now),
    // Member list shows the session title instead of the app name
    statusDisplayType: 2,
    buttons: [{ label: 'Get this status', url: PROJECT_URL }],
  };
}

function stepLine(
  session: Session,
  agents: RunningItem[],
  background: RunningItem[],
  others: number,
): string {
  const extras: string[] = [];
  const bgOnly = background.filter((b) => !agents.some((a) => a.id === b.id));
  if (agents.length > 0) extras.push(plural(agents.length, 'agent'));
  if (bgOnly.length > 0) extras.push(`${bgOnly.length} background`);
  if (others > 0) extras.push(`+${plural(others, 'session')}`);
  const step = session.status === 'idle' ? 'Idle' : session.details || 'Working';
  // Keep the counts visible: shorten the step, never the counts
  return withSuffix(
    `\u203a ${step}`,
    extras.join(' \u00b7 '),
    extras.length > 0 ? 50 : MAX_FIELD_LENGTH,
  );
}

/** "6 agents live › Explore repo, Review diff" — null when nothing is running */
function agentsLine(agents: RunningItem[], background: RunningItem[]): string | null {
  const agentIds = new Set(agents.map((a) => a.id));
  const bgOnly = background.filter((b) => !agentIds.has(b.id));
  if (agents.length > 0) {
    return fit(
      `${plural(agents.length, 'agent')} live \u203a ${agents.map((a) => a.label).join(', ')}`,
    );
  }
  if (bgOnly.length > 0) {
    return fit(`${bgOnly.length} in background \u203a ${bgOnly.map((b) => b.label).join(', ')}`);
  }
  return null;
}

/** Which animated art fits the session right now */
function artMode(session: Session): string {
  if (session.status === 'idle') return 'idle';
  const key = session.smallImageKey ?? 'thinking';
  return (LIVE_ART_MODES as readonly string[]).includes(key) ? key : 'thinking';
}

function artUrl(mode: string): string {
  return `${LIVE_ART_BASE}/${mode}.webp`;
}

/** ▰▰▰▱▱▱▱▱▱▱ — share of the context window in use */
export function meter(fraction: number, cells = 10): string {
  const filled = Math.min(cells, Math.max(0, Math.round(fraction * cells)));
  return '\u25b0'.repeat(filled) + '\u25b1'.repeat(cells - filled);
}

/** Sessions past 200k must be on a 1M-context model */
export function contextWindow(context: number): number {
  return context > 200_000 ? 1_000_000 : 200_000;
}

function tokensLine(
  session: number | undefined,
  account: number | null | undefined,
): string | null {
  if (account) {
    return fit(`Total Tokens Burned: ${formatTokens(account)} (+${formatTokens(session ?? 0)})`);
  }
  if (session) return fit(`Tokens Burned: ${formatTokens(session)} this session`);
  return null;
}

function contextLine(stats: TokenStats | undefined): string | null {
  if (!stats || stats.context <= 0) return null;
  const fraction = stats.context / contextWindow(stats.context);
  const now = `Context ${meter(fraction)} ${Math.round(fraction * 100)}% \u00b7 ${formatTokens(stats.context)}`;
  if (stats.compactions === 0) return fit(now);
  const total = stats.context + stats.compactedTokens;
  return fit(`${now} \u00b7 ${formatTokens(total)} incl. compacted`);
}

/** Hover text for the small image: every number, spelled out. */
export function statsSummary(
  stats: TokenStats | undefined,
  account: number | null | undefined,
): string | null {
  const parts: string[] = [];
  if (account) parts.push(`${formatTokens(account)} tokens all-time`);
  if (stats?.tokens) parts.push(`${formatTokens(stats.tokens)} this session`);
  if (stats?.context) {
    parts.push(
      stats.compactions > 0
        ? `context ${formatTokens(stats.context)} (${formatTokens(stats.context + stats.compactedTokens)} with compacted)`
        : `context ${formatTokens(stats.context)}`,
    );
  }
  return parts.length > 0 ? fit(parts.join(' \u00b7 ')) : null;
}

/** Same style as /stats: 950 → "950", 5_512 → "5.5k", 140_912_000 → "140.9m", 22.9e9 → "22.9b" */
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 1_000) return String(v);
  if (v < 1_000_000) return (v / 1_000).toFixed(1) + 'k';
  if (v < 1_000_000_000) return (v / 1_000_000).toFixed(1) + 'm';
  return (v / 1_000_000_000).toFixed(1) + 'b';
}

/** Hover text for the large image, e.g. "Agents: Explore repo, Review diff · Background: npm test" */
export function runningSummary(agents: RunningItem[], background: RunningItem[]): string | null {
  // Background agents show up in both lists — list them once, under Agents.
  const agentIds = new Set(agents.map((a) => a.id));
  const bgOnly = background.filter((b) => !agentIds.has(b.id));

  const parts: string[] = [];
  if (agents.length > 0) parts.push(`Agents: ${agents.map((a) => a.label).join(', ')}`);
  if (bgOnly.length > 0) parts.push(`Background: ${bgOnly.map((b) => b.label).join(', ')}`);
  if (parts.length === 0) return null;
  return fit(parts.join(' · '));
}

/** Append " · suffix" to text, shortening the text (not the suffix) so the line fits in maxLength. */
function withSuffix(text: string, suffix: string, maxLength: number = MAX_FIELD_LENGTH): string {
  if (!suffix) return fit(text);
  const tail = ` · ${suffix}`;
  const room = Math.max(maxLength, tail.length + 8) - tail.length;
  const head = text.length > room ? text.slice(0, Math.max(room - 1, 1)) + '…' : text;
  return fit(head + tail);
}

function fit(value: string): string {
  const v = value.replace(/\s+/g, ' ').trim();
  const out = v.length > MAX_FIELD_LENGTH ? v.slice(0, MAX_FIELD_LENGTH - 1) + '…' : v;
  // Discord requires at least 2 characters
  return out.length >= 2 ? out : out.padEnd(2, '⠀');
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function fileName(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1];
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}
