export type SessionStatus = 'active' | 'idle';

export interface ActivityCounts {
  edits: number;
  commands: number;
  searches: number;
  reads: number;
  thinks: number;
}

export function emptyActivityCounts(): ActivityCounts {
  return { edits: 0, commands: 0, searches: 0, reads: 0, thinks: 0 };
}

export interface Session {
  sessionId: string;
  pid: number;
  projectPath: string;
  projectName: string;
  details: string;
  smallImageKey: string;
  smallImageText: string;
  startedAt: number;
  lastActivityAt: number;
  status: SessionStatus;
  activityCounts: ActivityCounts;
  /** Session title from the transcript (the name shown in the Claude app), if any */
  title?: string | null;
  /** When the current step (details) began — drives the elapsed timer in live mode */
  stepStartedAt?: number;
  /** Subagents currently running in this session */
  agents?: RunningItem[];
  /** Background tasks (shells/agents started with run_in_background) still running */
  backgroundTasks?: RunningItem[];
  /** Token usage and context size read from the transcript */
  tokenStats?: TokenStats;
  /** The session's current task list, if it has one */
  plan?: PlanItem[];
}

export interface TokenStats {
  /** Tokens burned: input + cache writes + cache reads + output, session plus subagents */
  tokens: number;
  /** Prompt size of the latest main-thread request */
  context: number;
  /** How many times the conversation was compacted */
  compactions: number;
  /** Tokens dropped by compaction so far */
  compactedTokens: number;
}

/** One step of the session's task list (the desktop app's plan, or TodoWrite) */
export interface PlanItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface RunningItem {
  id: string;
  label: string;
  kind: 'agent' | 'shell';
  startedAt: number;
}

/** Raw lifecycle event forwarded by the hook to POST /sessions/:id/event */
export interface SessionEventRequest {
  event: string;
  toolName?: string | null;
  toolInput?: Record<string, unknown> | null;
  transcriptPath?: string | null;
  cwd?: string | null;
  source?: string | null;
  pid?: number;
}

export type DisplayMode = 'live' | 'classic';

export interface SessionStartRequest {
  pid: number;
  projectPath: string;
}

export interface SessionActivityRequest {
  details?: string | null;
  smallImageKey?: string;
  smallImageText?: string;
}

export interface DiscordActivity {
  details: string;
  state: string;
  largeImageKey: string;
  largeImageText: string;
  smallImageKey?: string;
  smallImageText?: string;
  startTimestamp: number;
  /** What the member list shows: 0 = app name, 1 = state, 2 = details */
  statusDisplayType?: 0 | 1 | 2;
  /** Up to two link buttons, shown to people viewing your profile */
  buttons?: { label: string; url: string }[];
  /** Overrides the top line (the app name); only the Social SDK bridge applies it */
  name?: string;
}

export interface AppConfig {
  discordClientId: string;
  daemonPort: number;
  staleCheckInterval: number;
  idleTimeout: number;
  removeTimeout: number;
  updateCheck: boolean;
  preset: string;
  display: DisplayMode;
  /** Send the card to the Discord desktop app over local RPC (off when the Social SDK bridge does it) */
  discordRpc: boolean;
}

export interface HealthResponse {
  connected: boolean;
  sessions: number;
  uptime: number;
  version: string;
  latestVersion?: string;
  updateAvailable?: boolean;
}

export interface UpdateCheckResult {
  latestVersion: string;
  currentVersion: string;
  updateAvailable: boolean;
  checkedAt: number;
}
