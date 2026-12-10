// Reads what hooks don't tell us straight from Claude Code's own files:
// the session title, running background tasks, and running subagents.
//
// - Title: the last `custom-title` entry in the session transcript (JSONL).
// - Start time: the first timestamped entry, so sessions first seen mid-way
//   (daemon restarted, installed later) still time from their real start.
// - Background tasks: `tool_use` blocks with `run_in_background: true`, until a
//   `<task-notification>` for that tool-use id reports a final status, or a
//   TaskStop/KillShell names its task id.
// - Subagents: `<transcript-dir>/<session-id>/subagents/*.meta.json` whose
//   `finished` flag is not true and whose files were touched recently.
// - Tokens: `message.usage` on assistant entries (input + cache + output), for the
//   session and all of its subagents — counted per entry, the same way /stats does.
// - Context: the prompt size of the latest main-thread request, plus everything
//   compaction dropped (`compact_boundary` → `cumulativeDroppedTokens`).
//
// Every file is read incrementally (only new bytes on each refresh).

import {
  openSync,
  readSync,
  fstatSync,
  closeSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join, dirname, basename, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { RunningItem, TokenStats, PlanItem } from '../shared/types.js';

const CHUNK_SIZE = 1 << 20; // 1 MiB
const BACKGROUND_TASK_TTL = 12 * 60 * 60 * 1000; // drop anything older than 12h
const SUBAGENT_STALE_AFTER = 15 * 60 * 1000; // meta not finished but untouched for 15m → dead

const NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const TOOL_USE_ID_RE = /<tool-use-id>([^<]+)<\/tool-use-id>/;
const STATUS_RE = /<status>([^<]+)<\/status>/;
const TIMESTAMP_RE = /"timestamp":"([^"]+)"/;

/** Only read transcripts that look like Claude Code's: a .jsonl file inside the home directory. */
export function isAllowedTranscriptPath(path: string, home: string = homedir()): boolean {
  if (!path.endsWith('.jsonl')) return false;
  const full = resolve(path);
  const root = resolve(home) + sep;
  return full.startsWith(root);
}

interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  input?: Record<string, unknown>;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface TranscriptEntry {
  type?: string;
  subtype?: string;
  timestamp?: string;
  isSidechain?: boolean;
  customTitle?: string;
  compactMetadata?: { preTokens?: number; postTokens?: number; cumulativeDroppedTokens?: number };
  toolUseResult?: { backgroundTaskId?: string } | string;
  message?: { id?: string; usage?: Usage; content?: ContentBlock[] | string };
}

/** Follows a growing JSONL file, handing each complete new line to a callback. */
export class JsonlTail {
  readonly path: string;
  private offset = 0;
  private partial = '';
  private decoder = new StringDecoder('utf8');

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Read bytes appended since the last call. Returns 'reset' if the file shrank
   * (replaced or truncated) and was re-read from the start. Never throws.
   */
  read(onLine: (line: string) => void): 'ok' | 'reset' | 'missing' {
    let fd: number;
    try {
      fd = openSync(this.path, 'r');
    } catch {
      return 'missing';
    }
    let result: 'ok' | 'reset' = 'ok';
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        this.offset = 0;
        this.partial = '';
        this.decoder = new StringDecoder('utf8');
        result = 'reset';
      }
      while (this.offset < size) {
        const len = Math.min(CHUNK_SIZE, size - this.offset);
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, this.offset);
        if (n <= 0) break;
        this.offset += n;
        const lines = (this.partial + this.decoder.write(buf.subarray(0, n))).split('\n');
        this.partial = lines.pop() ?? '';
        for (const line of lines) if (line) onLine(line);
      }
    } catch {
      // Ignore read errors; try again next time
    } finally {
      closeSync(fd);
    }
    return result;
  }
}

/** Token total over assistant entries, counted per entry like /stats does. */
export class UsageTally {
  total = 0;

  /** Returns the entry's prompt size (input + cache), or null if it carries no usage. */
  add(entry: TranscriptEntry): number | null {
    const usage = entry.type === 'assistant' ? entry.message?.usage : undefined;
    if (!usage || typeof usage !== 'object') return null;
    const prompt =
      num(usage.input_tokens) +
      num(usage.cache_creation_input_tokens) +
      num(usage.cache_read_input_tokens);
    this.total += prompt + num(usage.output_tokens);
    return prompt;
  }

  clear(): void {
    this.total = 0;
  }
}

export class TranscriptReader {
  readonly path: string;
  title: string | null = null;
  /** Timestamp of the first transcript entry — when the session really started. */
  startedAt: number | null = null;

  private tail: JsonlTail;
  private background = new Map<string, RunningItem>();
  private finished = new Set<string>();
  private taskIdToToolUseId = new Map<string, string>();

  private usage = new UsageTally();
  private currentContext = 0;
  private compactions = 0;
  private compactedTokens = 0;
  private subagentUsage = new Map<string, { tail: JsonlTail; tally: UsageTally }>();
  private planItems: PlanItem[] = [];

  constructor(path: string) {
    this.path = path;
    this.tail = new JsonlTail(path);
  }

  /** Read any bytes appended since the last refresh, in the transcript and subagent files. Never throws. */
  refresh(): void {
    if (this.tail.read((line) => this.processLine(line)) === 'reset') {
      this.clearState();
      this.tail = new JsonlTail(this.path);
      this.tail.read((line) => this.processLine(line));
    }
    this.refreshSubagentUsage();
  }

  /** Tokens burned (session + subagents) and context size, including what compaction dropped. */
  tokenStats(): TokenStats {
    let subagentTokens = 0;
    for (const { tally } of this.subagentUsage.values()) subagentTokens += tally.total;
    return {
      tokens: this.usage.total + subagentTokens,
      context: this.currentContext,
      compactions: this.compactions,
      compactedTokens: this.compactedTokens,
    };
  }

  /** Background tasks still running, oldest first. */
  runningBackgroundTasks(now: number = Date.now()): RunningItem[] {
    for (const [id, item] of this.background) {
      if (now - item.startedAt > BACKGROUND_TASK_TTL) this.background.delete(id);
    }
    return [...this.background.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Subagents of this session that are still running. */
  runningSubagents(now: number = Date.now()): RunningItem[] {
    return scanSubagents(subagentDirFor(this.path), now);
  }

  private clearState(): void {
    this.title = null;
    this.startedAt = null;
    this.background.clear();
    this.finished.clear();
    this.taskIdToToolUseId.clear();
    this.usage.clear();
    this.currentContext = 0;
    this.compactions = 0;
    this.compactedTokens = 0;
    this.planItems = [];
  }

  /** The latest task list, after any advance/done/start updates */
  plan(): PlanItem[] {
    return this.planItems.map((p) => ({ ...p }));
  }

  private refreshSubagentUsage(): void {
    const dir = subagentDirFor(this.path);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      let entry = this.subagentUsage.get(name);
      if (!entry) {
        entry = { tail: new JsonlTail(join(dir, name)), tally: new UsageTally() };
        this.subagentUsage.set(name, entry);
      }
      const { tally } = entry;
      const status = entry.tail.read((line) => {
        if (!line.includes('"usage"')) return;
        try {
          tally.add(JSON.parse(line) as TranscriptEntry);
        } catch {
          // skip malformed line
        }
      });
      if (status === 'reset') tally.clear();
    }
  }

  /** Exposed for tests: feed one transcript line. */
  processLine(line: string): void {
    if (this.startedAt === null) {
      const ts = TIMESTAMP_RE.exec(line)?.[1];
      const parsed = ts ? Date.parse(ts) : NaN;
      if (!Number.isNaN(parsed)) this.startedAt = parsed;
    }

    // Cheap substring checks first so we only JSON.parse lines we care about.
    const hasTitle = line.includes('"custom-title"');
    const hasBackground = line.includes('"run_in_background":true');
    const hasNotification = line.includes('<task-notification>');
    const hasTaskId = line.includes('"backgroundTaskId"');
    const hasStop = line.includes('"TaskStop"') || line.includes('"KillShell"');
    const hasUsage = line.includes('"usage"');
    const hasCompact = line.includes('"compact_boundary"');
    const hasPlan = line.includes('update_plan"') || line.includes('"TodoWrite"');
    if (
      !hasTitle &&
      !hasBackground &&
      !hasNotification &&
      !hasTaskId &&
      !hasStop &&
      !hasUsage &&
      !hasCompact &&
      !hasPlan
    )
      return;

    if (hasNotification) this.processNotifications(line);

    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line) as TranscriptEntry;
    } catch {
      return;
    }

    if (hasUsage) {
      const prompt = this.usage.add(entry);
      // Main-thread requests define the live context size
      if (prompt !== null && prompt > 0 && entry.isSidechain !== true) this.currentContext = prompt;
    }

    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const meta = entry.compactMetadata ?? {};
      this.compactions++;
      this.compactedTokens =
        typeof meta.cumulativeDroppedTokens === 'number'
          ? meta.cumulativeDroppedTokens
          : this.compactedTokens + Math.max(0, num(meta.preTokens) - num(meta.postTokens));
      if (typeof meta.postTokens === 'number') this.currentContext = meta.postTokens;
      return;
    }

    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
      const title = entry.customTitle.trim();
      this.title = title || null;
      return;
    }

    const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
    const startedAt = Date.parse(entry.timestamp ?? '') || Date.now();

    for (const block of blocks) {
      if (block.type === 'tool_use' && block.id && block.input) {
        if (block.input.run_in_background === true && !this.finished.has(block.id)) {
          const label =
            str(block.input.description) ??
            (block.name === 'Bash' ? 'Background command' : 'Background agent');
          this.background.set(block.id, {
            id: block.id,
            label,
            kind: block.name === 'Bash' ? 'shell' : 'agent',
            startedAt,
          });
        }
        if (hasPlan && block.name) this.applyPlanUpdate(block.name, block.input);
        if (block.name === 'TaskStop' || block.name === 'KillShell') {
          const taskId =
            str(block.input.task_id) ?? str(block.input.shell_id) ?? str(block.input.id);
          const toolUseId = taskId ? this.taskIdToToolUseId.get(taskId) : undefined;
          if (toolUseId) this.markFinished(toolUseId);
        }
      }
      if (block.type === 'tool_result' && block.tool_use_id && hasTaskId) {
        const result = entry.toolUseResult;
        const taskId = typeof result === 'object' && result ? result.backgroundTaskId : undefined;
        if (taskId) this.taskIdToToolUseId.set(taskId, block.tool_use_id);
      }
    }
  }

  /** Desktop app: mcp__ccd_turn__update_plan {items | advance | done/start}. CLI: TodoWrite {todos}. */
  private applyPlanUpdate(name: string, input: Record<string, unknown>): void {
    if (name === 'TodoWrite' && Array.isArray(input.todos)) {
      this.planItems = input.todos.flatMap((t) => {
        const todo = t as Record<string, unknown>;
        const status = planStatus(todo.status);
        const content =
          (status === 'in_progress' ? str(todo.activeForm) : undefined) ?? str(todo.content);
        return content ? [{ content, status }] : [];
      });
      return;
    }
    if (!name.endsWith('update_plan')) return;

    if (Array.isArray(input.items)) {
      this.planItems = input.items.flatMap((i) => {
        const item = i as Record<string, unknown>;
        const content = str(item.content);
        return content ? [{ content, status: planStatus(item.status) }] : [];
      });
      return;
    }
    const items = this.planItems;
    if (input.advance === true) {
      const cur = items.findIndex((p) => p.status === 'in_progress');
      if (cur >= 0) items[cur]!.status = 'completed';
      const next = items.findIndex((p, i) => i > cur && p.status === 'pending');
      if (next >= 0) items[next]!.status = 'in_progress';
    }
    if (Array.isArray(input.done)) {
      for (const n of input.done) {
        if (typeof n === 'number' && items[n - 1]) items[n - 1]!.status = 'completed';
      }
    }
    if (typeof input.start === 'number' && items[input.start - 1]) {
      for (const p of items) if (p.status === 'in_progress') p.status = 'completed';
      items[input.start - 1]!.status = 'in_progress';
    }
  }

  private processNotifications(line: string): void {
    // Notifications appear JSON-escaped inside the line; the tags themselves survive intact.
    for (const match of line.matchAll(NOTIFICATION_RE)) {
      const body = match[1];
      const toolUseId = TOOL_USE_ID_RE.exec(body)?.[1];
      const status = STATUS_RE.exec(body)?.[1];
      if (toolUseId && status && status !== 'running') this.markFinished(toolUseId);
    }
  }

  private markFinished(toolUseId: string): void {
    this.finished.add(toolUseId);
    this.background.delete(toolUseId);
  }
}

export function subagentDirFor(transcriptPath: string): string {
  return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
}

interface SubagentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  finished?: boolean;
}

export function scanSubagents(dir: string, now: number = Date.now()): RunningItem[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  const running: RunningItem[] = [];
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue;
    const metaPath = join(dir, name);
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as SubagentMeta;
      if (meta.finished === true) continue;

      const metaStat = statSync(metaPath);
      let lastTouched = metaStat.mtimeMs;
      try {
        lastTouched = Math.max(
          lastTouched,
          statSync(metaPath.replace(/\.meta\.json$/, '.jsonl')).mtimeMs,
        );
      } catch {
        // no transcript yet
      }
      if (now - lastTouched > SUBAGENT_STALE_AFTER) continue;

      running.push({
        id: meta.toolUseId ?? name,
        label: str(meta.description) ?? str(meta.agentType) ?? 'Subagent',
        kind: 'agent',
        startedAt: metaStat.birthtimeMs || metaStat.ctimeMs,
      });
    } catch {
      // Half-written or unreadable meta — skip
    }
  }
  return running.sort((a, b) => a.startedAt - b.startedAt);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function planStatus(value: unknown): PlanItem['status'] {
  return value === 'completed' || value === 'in_progress' ? value : 'pending';
}
