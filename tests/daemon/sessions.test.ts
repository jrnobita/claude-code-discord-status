import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionRegistry } from '../../src/daemon/sessions.js';

describe('SessionRegistry', () => {
  let registry: SessionRegistry;

  beforeEach(() => {
    registry = new SessionRegistry();
  });

  describe('startSession', () => {
    it('creates a new session', () => {
      const session = registry.startSession('s1', {
        pid: process.pid,
        projectPath: '/home/user/my-project',
      });

      expect(session.sessionId).toBe('s1');
      expect(session.projectName).toBe('my-project');
      expect(session.pid).toBe(process.pid);
      expect(session.status).toBe('active');
      expect(session.details).toBe('Starting session...');
    });

    it('triggers onChange callback', () => {
      const onChange = vi.fn();
      registry.onChange(onChange);

      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateActivity', () => {
    it('updates session details', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      const updated = registry.updateActivity('s1', {
        details: 'Editing file.ts',
        smallImageKey: 'coding',
        smallImageText: 'Writing code',
      });

      expect(updated?.details).toBe('Editing file.ts');
      expect(updated?.smallImageKey).toBe('coding');
    });

    it('returns null for unknown session', () => {
      const result = registry.updateActivity('nonexistent', { details: 'test' });
      expect(result).toBeNull();
    });

    it('marks session as active on update', () => {
      const session = registry.startSession('s1', {
        pid: process.pid,
        projectPath: '/tmp/project',
      });
      // Manually set idle for testing
      Object.assign(session, { status: 'idle' });

      registry.updateActivity('s1', { details: 'Working' });

      expect(registry.getSession('s1')?.status).toBe('active');
    });

    it('triggers onChange callback', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      const onChange = vi.fn();
      registry.onChange(onChange);

      registry.updateActivity('s1', { details: 'test' });

      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('endSession', () => {
    it('removes the session', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      const result = registry.endSession('s1');

      expect(result).toBe(true);
      expect(registry.getSession('s1')).toBeUndefined();
      expect(registry.getSessionCount()).toBe(0);
    });

    it('returns false for unknown session', () => {
      expect(registry.endSession('nonexistent')).toBe(false);
    });

    it('triggers onChange callback', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      const onChange = vi.fn();
      registry.onChange(onChange);

      registry.endSession('s1');

      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('getAllSessions', () => {
    it('returns all sessions', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/a' });
      registry.startSession('s2', { pid: process.pid, projectPath: '/tmp/b' });

      const sessions = registry.getAllSessions();
      expect(sessions).toHaveLength(2);
    });
  });

  describe('checkStaleSessions', () => {
    it('removes sessions with dead PIDs on Unix', () => {
      const unixRegistry = new SessionRegistry('linux');
      unixRegistry.startSession('s1', { pid: 999999, projectPath: '/tmp/project' });

      unixRegistry.checkStaleSessions(600_000, 1_800_000);

      expect(unixRegistry.getSessionCount()).toBe(0);
    });

    it('marks sessions idle instead of removing on Windows when PID is dead', () => {
      const winRegistry = new SessionRegistry('win32');
      winRegistry.startSession('s1', { pid: 999999, projectPath: '/tmp/project' });

      winRegistry.checkStaleSessions(600_000, 1_800_000);

      expect(winRegistry.getSessionCount()).toBe(1);
      expect(winRegistry.getSession('s1')!.status).toBe('idle');
    });

    it('marks sessions idle after idleTimeout', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      // Manually set lastActivityAt to past
      const session = registry.getSession('s1')!;
      session.lastActivityAt = Date.now() - 700_000; // 11+ minutes ago

      registry.checkStaleSessions(600_000, 1_800_000);

      expect(registry.getSession('s1')?.status).toBe('idle');
    });

    it('removes sessions after removeTimeout', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      const session = registry.getSession('s1')!;
      session.lastActivityAt = Date.now() - 2_000_000; // 33+ minutes ago

      registry.checkStaleSessions(600_000, 1_800_000);

      expect(registry.getSessionCount()).toBe(0);
    });

    it('triggers onChange when sessions are cleaned up', () => {
      registry.startSession('s1', { pid: 999999, projectPath: '/tmp/project' });

      const onChange = vi.fn();
      registry.onChange(onChange);

      registry.checkStaleSessions(600_000, 1_800_000);

      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('activity counters', () => {
    it('initializes counters at zero', () => {
      const session = registry.startSession('s1', {
        pid: process.pid,
        projectPath: '/tmp/project',
      });

      expect(session.activityCounts).toEqual({
        edits: 0,
        commands: 0,
        searches: 0,
        reads: 0,
        thinks: 0,
      });
    });

    it('increments edits for coding smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'coding' });
      registry.updateActivity('s1', { smallImageKey: 'coding' });

      expect(registry.getSession('s1')?.activityCounts.edits).toBe(2);
    });

    it('increments commands for terminal smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'terminal' });

      expect(registry.getSession('s1')?.activityCounts.commands).toBe(1);
    });

    it('increments searches for searching smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'searching' });

      expect(registry.getSession('s1')?.activityCounts.searches).toBe(1);
    });

    it('increments reads for reading smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'reading' });

      expect(registry.getSession('s1')?.activityCounts.reads).toBe(1);
    });

    it('increments thinks for thinking smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'thinking' });

      expect(registry.getSession('s1')?.activityCounts.thinks).toBe(1);
    });

    it('does not increment for starting smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'starting' });

      const counts = registry.getSession('s1')?.activityCounts;
      expect(counts?.edits).toBe(0);
      expect(counts?.commands).toBe(0);
      expect(counts?.searches).toBe(0);
      expect(counts?.reads).toBe(0);
      expect(counts?.thinks).toBe(0);
    });

    it('does not increment for idle smallImageKey', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'idle' });

      const counts = registry.getSession('s1')?.activityCounts;
      expect(counts?.edits).toBe(0);
      expect(counts?.commands).toBe(0);
      expect(counts?.searches).toBe(0);
      expect(counts?.reads).toBe(0);
      expect(counts?.thinks).toBe(0);
    });

    it('accumulates across multiple updates', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/project' });

      registry.updateActivity('s1', { smallImageKey: 'coding' });
      registry.updateActivity('s1', { smallImageKey: 'coding' });
      registry.updateActivity('s1', { smallImageKey: 'terminal' });
      registry.updateActivity('s1', { smallImageKey: 'searching' });
      registry.updateActivity('s1', { smallImageKey: 'reading' });
      registry.updateActivity('s1', { smallImageKey: 'thinking' });
      registry.updateActivity('s1', { smallImageKey: 'coding' });

      const counts = registry.getSession('s1')?.activityCounts;
      expect(counts?.edits).toBe(3);
      expect(counts?.commands).toBe(1);
      expect(counts?.searches).toBe(1);
      expect(counts?.reads).toBe(1);
      expect(counts?.thinks).toBe(1);
    });
  });

  describe('findSessionByProjectPath', () => {
    it('finds a session by project path', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/my-project' });

      const found = registry.findSessionByProjectPath('/tmp/my-project');
      expect(found?.sessionId).toBe('s1');
    });

    it('returns undefined for unknown path', () => {
      expect(registry.findSessionByProjectPath('/unknown')).toBeUndefined();
    });
  });

  describe('handleEvent', () => {
    it('ignores events for unknown sessions without cwd/pid', () => {
      expect(registry.handleEvent('x', { event: 'Stop' })).toBeNull();
      expect(registry.getSessionCount()).toBe(0);
    });

    it('registers the session on first event', () => {
      const session = registry.handleEvent('s1', {
        event: 'UserPromptSubmit',
        cwd: '/tmp/proj',
        pid: process.pid,
      });
      expect(session?.projectName).toBe('proj');
      expect(session?.details).toBe('Thinking...');
    });

    it('uses tool labels and counts tool activity', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/p' });
      const session = registry.handleEvent('s1', {
        event: 'PreToolUse',
        toolName: 'Edit',
        toolInput: { file_path: '/tmp/p/a.ts' },
      });
      expect(session?.details).toBe('Editing a.ts');
      expect(session?.smallImageKey).toBe('coding');
      expect(session?.activityCounts.edits).toBe(1);
    });

    it('keeps the current step for bookkeeping tools', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/p' });
      registry.handleEvent('s1', {
        event: 'PreToolUse',
        toolName: 'Bash',
        toolInput: { description: 'Build it' },
      });
      const session = registry.handleEvent('s1', { event: 'PreToolUse', toolName: 'ToolSearch' });
      expect(session?.details).toBe('Build it');
    });

    it('restarts the step timer only when the step changes', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/p' });
        registry.handleEvent('s1', {
          event: 'PreToolUse',
          toolName: 'Read',
          toolInput: { file_path: 'a' },
        });
        vi.setSystemTime(1_005_000);
        registry.handleEvent('s1', {
          event: 'PreToolUse',
          toolName: 'Read',
          toolInput: { file_path: 'a' },
        });
        expect(registry.getSession('s1')?.stepStartedAt).toBe(1_000_000);
        vi.setSystemTime(1_009_000);
        registry.handleEvent('s1', {
          event: 'PreToolUse',
          toolName: 'Read',
          toolInput: { file_path: 'b' },
        });
        expect(registry.getSession('s1')?.stepStartedAt).toBe(1_009_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not read transcripts outside the home directory', () => {
      const session = registry.handleEvent('s1', {
        event: 'Stop',
        cwd: '/tmp/p',
        pid: process.pid,
        transcriptPath: '/etc/passwd',
      });
      expect(session?.title).toBeNull();
    });

    it('removes the session on SessionEnd', () => {
      registry.startSession('s1', { pid: process.pid, projectPath: '/tmp/p' });
      registry.handleEvent('s1', { event: 'SessionEnd' });
      expect(registry.getSession('s1')).toBeUndefined();
    });
  });
});
