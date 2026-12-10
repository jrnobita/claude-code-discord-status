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

import type { DiscordActivity, PlanItem, RunningItem, Session } from '../shared/types.js';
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

/** How long each view of the second line stays up, in ms. Views with nothing to show are skipped. */
export const ROTATION = [
  { view: 'task', ms: 12_000 },
  { view: 'step', ms: 8_000 },
  { view: 'agents', ms: 10_000 },
  { view: 'processes', ms: 8_000 },
  { view: 'sessions', ms: 8_000 },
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

/** Discord caps text at 128; the Social SDK counts UTF-8 bytes, so budget in bytes. */
const MAX_BYTES = 126;

/**
 * Build the live-feed card for the most recently active session.
 *
 *   Claude Code                                    app name
 *   Animation history video prompt                 details: session title
 *   Task 3/6 › Wire art into daemon and bridge     state: rotates task → step → agents → processes → sessions
 *   2:05:09                                        timer: since the session started
 *
 * Large image: animated art for the current activity. Hover it for every agent and
 * process; hover the small badge for every session.
 */
export function resolveLivePresence(
  sessions: Session[],
  now: number = Date.now(),
): DiscordActivity | null {
  const session = getMostRecentSession(sessions);
  if (!session) return null;

  const title = sessionTitle(session);
  const agents = session.agents ?? [];
  const agentIds = new Set(agents.map((a) => a.id));
  // Background agents show up in both lists; count them once, as agents
  const processes = (session.backgroundTasks ?? []).filter((b) => !agentIds.has(b.id));
  const others = sessions
    .filter((s) => s !== session)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const lines: Record<View, string | null> = {
    task: taskLine(session.plan ?? []),
    step: stepLine(session, agents, processes, others.length),
    agents: listLine(
      plural(agents.length, 'agent'),
      agents.map((a) => a.label),
    ),
    processes: listLine(
      plural(processes.length, 'process', 'processes'),
      processes.map((p) => p.label),
    ),
    sessions:
      others.length > 0
        ? listLine(plural(others.length + 1, 'session'), [title, ...others.map(sessionTitle)])
        : null,
  };
  const view = currentView(now);
  const shown: View = lines[view] ? view : 'step';
  const art =
    shown === 'agents'
      ? 'agents'
      : shown === 'processes'
        ? 'terminal'
        : shown === 'sessions'
          ? 'claude'
          : artMode(session);

  return {
    name: 'Claude Code',
    details: fit(title),
    state: lines[shown] ?? stepLine(session, agents, processes, others.length),
    largeImageKey: artUrl(art),
    largeImageText: runningSummary(agents, processes) ?? LARGE_IMAGE_TEXT,
    smallImageKey: `${LIVE_ART_BASE}/badge.webp`,
    smallImageText:
      others.length > 0
        ? listLine('Sessions', [title, ...others.map(sessionTitle)], ': ', ' \u00b7 ')!
        : (planSummary(session.plan ?? []) ?? 'Claude Code'),
    startTimestamp: Math.min(session.startedAt, now),
    // Member list shows the session title instead of the app name
    statusDisplayType: 2,
    buttons: [{ label: 'Get this status', url: PROJECT_URL }],
  };
}

function sessionTitle(session: Session): string {
  return session.title?.trim() || session.projectName || 'Claude Code';
}

function stepLine(
  session: Session,
  agents: RunningItem[],
  processes: RunningItem[],
  others: number,
): string {
  const extras: string[] = [];
  if (agents.length > 0) extras.push(plural(agents.length, 'agent'));
  if (processes.length > 0) extras.push(plural(processes.length, 'process', 'processes'));
  if (others > 0) extras.push(`+${plural(others, 'session')}`);
  const step = session.status === 'idle' ? 'Idle' : session.details || 'Working';
  // Keep the counts visible: shorten the step, never the counts
  return withSuffix(
    `\u203a ${step}`,
    extras.join(' \u00b7 '),
    extras.length > 0 ? 80 : MAX_FIELD_LENGTH,
  );
}

/** "Task 3/6 › Wire art into daemon and bridge" — null without a task list */
export function taskLine(plan: PlanItem[]): string | null {
  if (plan.length === 0) return null;
  const done = plan.filter((p) => p.status === 'completed').length;
  const idx = plan.findIndex((p) => p.status === 'in_progress');
  if (idx >= 0) return fitBytes(`Task ${idx + 1}/${plan.length} \u203a ${plan[idx]!.content}`);
  if (done === plan.length) return fitBytes(`All ${plan.length} tasks done \u2713`);
  const next = plan.findIndex((p) => p.status === 'pending');
  return fitBytes(`Task ${next + 1}/${plan.length} \u203a ${plan[next]!.content}`);
}

/** "3/6 done · now: …" for the badge hover when there is only one session */
function planSummary(plan: PlanItem[]): string | null {
  if (plan.length === 0) return null;
  const done = plan.filter((p) => p.status === 'completed').length;
  const rest = plan.filter((p) => p.status !== 'completed').map((p) => p.content);
  return listLine(`${done}/${plan.length} tasks done`, rest, ' \u00b7 next: ', ', ');
}

/**
 * "6 agents › Explore repo, Review diff, web-fetch +3 more" — fits as many names as
 * Discord allows, then counts the rest. Null for an empty list.
 */
export function listLine(
  head: string,
  names: string[],
  sep = ' \u203a ',
  join = ', ',
  maxBytes = MAX_BYTES,
): string | null {
  const clean = names.map((n) => n.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (clean.length === 0) return null;
  let out = head + sep;
  for (let i = 0; i < clean.length; i++) {
    const piece = (i > 0 ? join : '') + clean[i];
    const left = clean.length - i - 1;
    const more = left > 0 ? ` +${left} more` : '';
    if (bytes(out + piece + more) <= maxBytes) {
      out += piece;
      continue;
    }
    if (i === 0) {
      // Not even the first name fits: shorten it
      const room = Math.max(4, maxBytes - bytes(out + more) - 3);
      return out + cutBytes(clean[0]!, room) + '\u2026' + more;
    }
    return out + ` +${clean.length - i} more`;
  }
  return out;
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

function bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** Cut to at most n UTF-8 bytes without splitting a character */
function cutBytes(s: string, n: number): string {
  let out = '';
  for (const ch of s) {
    if (bytes(out + ch) > n) break;
    out += ch;
  }
  return out.trimEnd();
}

function fitBytes(s: string): string {
  const v = s.replace(/\s+/g, ' ').trim();
  return bytes(v) <= MAX_BYTES ? v : cutBytes(v, MAX_BYTES - 3) + '\u2026';
}

/** Same style as /stats: 950 → "950", 5_512 → "5.5k", 140_912_000 → "140.9m", 22.9e9 → "22.9b" */
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 1_000) return String(v);
  if (v < 1_000_000) return (v / 1_000).toFixed(1) + 'k';
  if (v < 1_000_000_000) return (v / 1_000_000).toFixed(1) + 'm';
  return (v / 1_000_000_000).toFixed(1) + 'b';
}

/** Hover text for the large image: every agent and process, as many as fit. */
export function runningSummary(agents: RunningItem[], processes: RunningItem[]): string | null {
  const parts: string[] = [];
  if (agents.length > 0)
    parts.push(
      listLine(
        'Agents',
        agents.map((a) => a.label),
        ': ',
      )!,
    );
  if (processes.length > 0) {
    const left = MAX_BYTES - bytes(parts.join(' \u00b7 ')) - 4;
    const line = listLine(
      'Processes',
      processes.map((p) => p.label),
      ': ',
      ', ',
      left,
    );
    if (line && left > 24) parts.push(line);
  }
  return parts.length > 0 ? parts.join(' \u00b7 ') : null;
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

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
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
