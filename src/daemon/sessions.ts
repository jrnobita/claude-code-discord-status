import { basename } from 'node:path';
import type {
  Session,
  SessionStartRequest,
  SessionActivityRequest,
  SessionEventRequest,
  ActivityCounts,
  RunningItem,
} from '../shared/types.js';
import { emptyActivityCounts } from '../shared/types.js';
import { describeToolStep, type Step } from './live.js';
import { TranscriptReader, isAllowedTranscriptPath } from './transcript.js';

const COUNTER_MAP: Record<string, keyof ActivityCounts> = {
  coding: 'edits',
  terminal: 'commands',
  searching: 'searches',
  reading: 'reads',
  thinking: 'thinks',
};

export class SessionRegistry {
  private sessions = new Map<string, Session>();
  private transcripts = new Map<string, TranscriptReader>();
  private onChangeCallback: (() => void) | null = null;
  private readonly platform: NodeJS.Platform;

  constructor(platform?: NodeJS.Platform) {
    this.platform = platform ?? process.platform;
  }

  onChange(callback: () => void): void {
    this.onChangeCallback = callback;
  }

  private notifyChange(): void {
    this.onChangeCallback?.();
  }

  startSession(sessionId: string, request: SessionStartRequest): Session {
    const now = Date.now();
    const session: Session = {
      sessionId,
      pid: request.pid,
      projectPath: request.projectPath,
      projectName: basename(request.projectPath),
      details: 'Starting session...',
      smallImageKey: 'starting',
      smallImageText: 'Starting up',
      startedAt: now,
      lastActivityAt: now,
      status: 'active',
      activityCounts: emptyActivityCounts(),
      title: null,
      stepStartedAt: now,
      agents: [],
      backgroundTasks: [],
    };
    this.sessions.set(sessionId, session);
    this.notifyChange();
    return session;
  }

  updateActivity(sessionId: string, request: SessionActivityRequest): Session | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    const now = Date.now();

    if (request.details !== undefined) {
      const next = request.details ?? session.details;
      if (next !== session.details) session.stepStartedAt = now;
      session.details = next;
    }
    if (request.smallImageKey !== undefined) {
      session.smallImageKey = request.smallImageKey;
    }
    if (request.smallImageText !== undefined) {
      session.smallImageText = request.smallImageText;
    }

    const counterKey = COUNTER_MAP[session.smallImageKey];
    if (counterKey) {
      session.activityCounts[counterKey]++;
    }

    session.lastActivityAt = now;
    session.status = 'active';

    this.notifyChange();
    return session;
  }

  /**
   * Handle a raw lifecycle event from the hook (POST /sessions/:id/event).
   * Registers the session on first sight, so sessions that started before the
   * daemon (or before install) still show up.
   */
  handleEvent(sessionId: string, event: SessionEventRequest): Session | null {
    if (event.event === 'SessionEnd') {
      this.endSession(sessionId);
      return null;
    }

    let session = this.sessions.get(sessionId);
    if (!session) {
      if (!event.cwd || !event.pid) return null;
      session = this.startSession(sessionId, { pid: event.pid, projectPath: event.cwd });
    }

    if (event.transcriptPath && !this.transcripts.has(sessionId)) {
      if (isAllowedTranscriptPath(event.transcriptPath)) {
        this.transcripts.set(sessionId, new TranscriptReader(event.transcriptPath));
      }
    }

    const step = stepForEvent(event);
    const now = Date.now();
    if (step) {
      if (step.label !== session.details) session.stepStartedAt = now;
      session.details = step.label;
      session.smallImageKey = step.icon;
      session.smallImageText = step.iconText;
      const counterKey = event.event === 'PreToolUse' ? COUNTER_MAP[step.icon] : undefined;
      if (counterKey) session.activityCounts[counterKey]++;
    }

    this.refreshFromTranscript(session);
    session.lastActivityAt = now;
    session.status = 'active';
    this.notifyChange();
    return session;
  }

  /**
   * Re-read transcripts and subagent files for every session. Called on a timer so
   * agents and background tasks that finish between hook events drop off the card.
   */
  refreshRunning(): void {
    let changed = false;
    for (const session of this.sessions.values()) {
      if (this.refreshFromTranscript(session)) changed = true;
    }
    if (changed) this.notifyChange();
  }

  /** Returns true if title, agents, background tasks, stats or the task list changed. */
  private refreshFromTranscript(session: Session): boolean {
    const reader = this.transcripts.get(session.sessionId);
    if (!reader) return false;

    reader.refresh();
    const now = Date.now();
    const title = reader.title;
    const agents = reader.runningSubagents(now);
    const background = reader.runningBackgroundTasks(now);
    const stats = reader.tokenStats();
    const plan = reader.plan();
    const prev = session.tokenStats;
    const statsChanged =
      !prev ||
      prev.tokens !== stats.tokens ||
      prev.context !== stats.context ||
      prev.compactions !== stats.compactions;

    let startChanged = false;
    if (reader.startedAt !== null && reader.startedAt < session.startedAt) {
      session.startedAt = reader.startedAt;
      startChanged = true;
    }

    const changed =
      startChanged ||
      statsChanged ||
      title !== (session.title ?? null) ||
      !sameItems(agents, session.agents ?? []) ||
      !sameItems(background, session.backgroundTasks ?? []) ||
      JSON.stringify(plan) !== JSON.stringify(session.plan ?? []);

    session.title = title;
    session.agents = agents;
    session.backgroundTasks = background;
    session.tokenStats = stats;
    session.plan = plan;
    return changed;
  }

  endSession(sessionId: string): boolean {
    this.transcripts.delete(sessionId);
    const existed = this.sessions.delete(sessionId);
    if (existed) {
      this.notifyChange();
    }
    return existed;
  }

  getSession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  getAllSessions(): Session[] {
    return Array.from(this.sessions.values());
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  checkStaleSessions(idleTimeout: number, removeTimeout: number): void {
    const now = Date.now();
    let changed = false;

    for (const [id, session] of this.sessions) {
      const elapsed = now - session.lastActivityAt;

      // Check activity timeout (always applies)
      if (elapsed >= removeTimeout) {
        this.sessions.delete(id);
        this.transcripts.delete(id);
        changed = true;
        continue;
      }

      // Check PID liveness
      if (!this.isPidAlive(session.pid)) {
        if (this.platform === 'win32') {
          // On Windows, hook PIDs are transient shells — mark idle instead of removing.
          // The session stays alive as long as hooks keep refreshing lastActivityAt.
          if (session.status !== 'idle') {
            session.status = 'idle';
            changed = true;
          }
        } else {
          // On Unix, PID is Claude Code's actual PID — if dead, remove immediately
          this.sessions.delete(id);
          this.transcripts.delete(id);
          changed = true;
        }
        continue;
      }

      if (elapsed >= idleTimeout && session.status !== 'idle') {
        session.status = 'idle';
        changed = true;
      }
    }

    if (changed) {
      this.notifyChange();
    }
  }

  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  findSessionByProjectPath(projectPath: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.projectPath === projectPath) {
        return session;
      }
    }
    return undefined;
  }
}

function stepForEvent(event: SessionEventRequest): Step | null {
  switch (event.event) {
    case 'SessionStart':
      return event.source === 'resume'
        ? { label: 'Resuming session...', icon: 'starting', iconText: 'Starting up' }
        : { label: 'Starting session...', icon: 'starting', iconText: 'Starting up' };
    case 'UserPromptSubmit':
      return { label: 'Thinking...', icon: 'thinking', iconText: 'Thinking...' };
    case 'PreToolUse':
      return event.toolName ? describeToolStep(event.toolName, event.toolInput ?? {}) : null;
    case 'Stop':
      return { label: 'Finished', icon: 'idle', iconText: 'Idle' };
    case 'Notification':
      return { label: 'Waiting for you', icon: 'idle', iconText: 'Waiting for input' };
    default:
      // SubagentStart / SubagentStop etc. only trigger a refresh
      return null;
  }
}

function sameItems(a: RunningItem[], b: RunningItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, i) => item.id === b[i].id && item.label === b[i].label);
}
