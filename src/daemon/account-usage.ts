// All-time token total, matching Claude Code's /stats screen.
//
// /stats keeps per-model totals in ~/.claude/stats-cache.json, computed for every
// day up to `lastComputedDate`. It adds the days after that live from the
// transcripts — and so do we: total = cached modelUsage + usage in transcript
// entries dated after lastComputedDate. Only recently modified transcripts are
// read, incrementally, so this stays cheap.
//
// Without a stats cache (never ran /stats) every transcript is counted.

import { readFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CHUNK_SIZE = 4 << 20; // 4 MiB

interface FileState {
  /** Bytes consumed (always just after a newline) */
  offset: number;
  /** Tokens counted from this file so far */
  tokens: number;
}

interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

interface StatsCache {
  lastComputedDate?: string;
  modelUsage?: Record<string, ModelUsage>;
}

export interface StatsBase {
  /** Tokens /stats has already counted */
  tokens: number;
  /** Count transcript entries at or after this time (ms); 0 = count everything */
  cutoff: number;
}

/** Read /stats' cache: its token total and where it stops. */
export function readStatsBase(path: string): StatsBase {
  try {
    const cache = JSON.parse(readFileSync(path, 'utf-8')) as StatsCache;
    let tokens = 0;
    for (const u of Object.values(cache.modelUsage ?? {})) {
      tokens +=
        num(u.inputTokens) +
        num(u.outputTokens) +
        num(u.cacheReadInputTokens) +
        num(u.cacheCreationInputTokens);
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cache.lastComputedDate ?? '');
    // /stats buckets by local calendar day: count from local midnight after lastComputedDate
    const cutoff = m ? new Date(+m[1], +m[2] - 1, +m[3] + 1).getTime() : 0;
    return { tokens, cutoff };
  } catch {
    return { tokens: 0, cutoff: 0 };
  }
}

export class AccountUsage {
  private readonly root: string;
  private readonly statsPath: string;
  private base: StatsBase = { tokens: 0, cutoff: 0 };
  private files = new Map<string, FileState>();
  private scanning = false;
  private _ready = false;

  constructor(
    root: string = join(homedir(), '.claude', 'projects'),
    statsPath: string = join(homedir(), '.claude', 'stats-cache.json'),
  ) {
    this.root = root;
    this.statsPath = statsPath;
  }

  /** True once the first scan has finished. */
  get ready(): boolean {
    return this._ready;
  }

  get total(): number {
    let sum = this.base.tokens;
    for (const state of this.files.values()) sum += state.tokens;
    return sum;
  }

  /** Re-read the stats cache and new transcript bytes. Returns true if the total changed. Never throws. */
  async scan(): Promise<boolean> {
    if (this.scanning) return false;
    this.scanning = true;
    const before = this.total;
    try {
      const base = readStatsBase(this.statsPath);
      if (base.cutoff !== this.base.cutoff) {
        // /stats recomputed (new day folded into its cache): recount what's after it
        this.files.clear();
      }
      this.base = base;

      for (const path of await listJsonl(this.root)) {
        await this.scanFile(path);
      }
      this._ready = true;
    } catch {
      // Keep whatever we have; try again next time
    } finally {
      this.scanning = false;
    }
    return this.total !== before;
  }

  private async scanFile(path: string): Promise<void> {
    let size: number;
    let mtime: number;
    try {
      const s = await stat(path);
      size = s.size;
      mtime = s.mtimeMs;
    } catch {
      return;
    }
    // Untouched since the cutoff: everything in it is already in /stats' cache
    if (mtime < this.base.cutoff) return;

    let state = this.files.get(path);
    if (!state || size < state.offset) {
      state = { offset: 0, tokens: 0 };
      this.files.set(path, state);
    }
    if (size === state.offset) return;

    const handle = await open(path, 'r');
    try {
      let pending = Buffer.alloc(0);
      let position = state.offset;
      while (position < size) {
        const buf = Buffer.alloc(Math.min(CHUNK_SIZE, size - position));
        const { bytesRead } = await handle.read(buf, 0, buf.length, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        const chunk = buf.subarray(0, bytesRead);
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;

        const lastNewline = pending.lastIndexOf(0x0a);
        if (lastNewline === -1) continue; // one very long line — keep reading
        const complete = pending.subarray(0, lastNewline).toString('utf8');
        pending = pending.subarray(lastNewline + 1);
        for (const line of complete.split('\n')) countLine(line, state, this.base.cutoff);
        // Everything up to the last newline is consumed; the rest is re-read next time
        state.offset = position - pending.length;
      }
    } finally {
      await handle.close();
    }
  }
}

/** Count one transcript line's tokens into state if it is dated at/after cutoff. Exported for tests. */
export function countLine(line: string, state: FileState, cutoff: number = 0): void {
  // Top-level keys are unescaped; the same text quoted inside message content is
  // escaped, so these checks don't match transcripts that merely mention them.
  if (!line.includes('"usage"') || !line.includes('"type":"assistant"')) return;
  let entry: {
    type?: string;
    timestamp?: string;
    message?: { id?: string; usage?: Record<string, unknown> };
  };
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (entry.type !== 'assistant' || !entry.message?.usage) return;
  if (cutoff > 0) {
    const ts = Date.parse(entry.timestamp ?? '');
    if (Number.isNaN(ts) || ts < cutoff) return;
  }

  // Counted per entry, like /stats (a streamed reply is several entries)

  const u = entry.message.usage;
  state.tokens +=
    num(u.input_tokens) +
    num(u.output_tokens) +
    num(u.cache_creation_input_tokens) +
    num(u.cache_read_input_tokens);
}

async function listJsonl(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  };
  await walk(root);
  return out;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
