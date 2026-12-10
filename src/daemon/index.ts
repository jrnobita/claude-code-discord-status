import { writeFileSync, mkdirSync } from 'node:fs';
import { loadConfig } from '../shared/config.js';
import { getPreset } from '../presets/index.js';
import { CONFIG_DIR, PID_FILE, UPDATE_CHECK_INTERVAL } from '../shared/constants.js';
import { SessionRegistry } from './sessions.js';
import { resolvePresence } from './resolver.js';
import { resolveLivePresence } from './live.js';
import { AccountUsage } from './account-usage.js';
import { DiscordClient } from './discord.js';
import { createDaemonServer } from './server.js';
import { VERSION } from '../shared/version.js';
import { checkForUpdate } from '../shared/update-checker.js';
import type { UpdateCheckResult } from '../shared/types.js';

const config = loadConfig();
const preset = getPreset(config.preset);
const startTime = Date.now();

// Ensure config directory exists
mkdirSync(CONFIG_DIR, { recursive: true });

// Write PID file
writeFileSync(PID_FILE, process.pid.toString(), 'utf-8');

// Update check state
let latestUpdateCheck: UpdateCheckResult | null = null;

async function runUpdateCheck(): Promise<void> {
  try {
    latestUpdateCheck = await checkForUpdate(config.updateCheck);
  } catch {
    // Must never crash the daemon
  }
}

// Initialize components
const registry = new SessionRegistry();
const discord = new DiscordClient(config.discordClientId);
const server = createDaemonServer(
  registry,
  () => ({
    connected: discord.isConnected(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
    version: VERSION,
    latestVersion: latestUpdateCheck?.latestVersion,
    updateAvailable: latestUpdateCheck?.updateAvailable,
  }),
  () => lastActivity,
);

// Discord allows ~5 presence updates per 20s. Coalesce bursts of hook events into
// at most one push every PUSH_INTERVAL, always sending the latest state.
const PUSH_INTERVAL = 4_000;
const RUNNING_REFRESH_INTERVAL = 5_000;
const ACCOUNT_SCAN_INTERVAL = 60_000;
const accountUsage = new AccountUsage();
let lastPushAt = 0;
let lastPushed = '';
let lastActivity: unknown = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;

function pushPresence(): void {
  pushTimer = null;
  lastPushAt = Date.now();
  const sessions = registry.getAllSessions();
  const activity =
    config.display === 'live'
      ? resolveLivePresence(sessions, Date.now(), {
          accountTokens: accountUsage.ready ? accountUsage.total : null,
        })
      : resolvePresence(sessions, preset);

  const key = JSON.stringify(activity);
  if (key === lastPushed) return;
  lastPushed = key;
  lastActivity = activity;

  if (activity) {
    void discord.setActivity(activity);
  } else {
    void discord.clearActivity();
  }
}

function schedulePush(): void {
  if (pushTimer) return;
  const wait = Math.max(0, lastPushAt + PUSH_INTERVAL - Date.now());
  pushTimer = setTimeout(pushPresence, wait);
}

// Wire registry changes to presence resolver
registry.onChange(schedulePush);

// When Discord (re)connects, resend the current card
discord.onReady(() => {
  lastPushed = '';
  schedulePush();
});

// Keep agent / background-task counts fresh between hook events, and let the
// second line rotate (step → tokens → context) even when nothing else changes.
const runningInterval = setInterval(() => {
  registry.refreshRunning();
  if (config.display === 'live') schedulePush();
}, RUNNING_REFRESH_INTERVAL);

// All-time token total: first scan in the background, then only new bytes each minute
async function runAccountScan(): Promise<void> {
  if (config.display !== 'live') return;
  if (await accountUsage.scan()) schedulePush();
}
void runAccountScan();
const accountScanInterval = setInterval(() => void runAccountScan(), ACCOUNT_SCAN_INTERVAL);

// Stale session cleanup
const staleInterval = setInterval(() => {
  registry.checkStaleSessions(config.idleTimeout, config.removeTimeout);
}, config.staleCheckInterval);

// Background update checks
void runUpdateCheck();
const updateCheckInterval = setInterval(() => void runUpdateCheck(), UPDATE_CHECK_INTERVAL);

// Graceful shutdown
async function shutdown(): Promise<void> {
  console.log('Shutting down...');
  clearInterval(staleInterval);
  clearInterval(runningInterval);
  clearInterval(accountScanInterval);
  if (pushTimer) clearTimeout(pushTimer);
  clearInterval(updateCheckInterval);

  server.close();
  await discord.destroy();

  try {
    const { readFileSync, unlinkSync } = await import('node:fs');
    const filePid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
    if (filePid === process.pid) {
      unlinkSync(PID_FILE);
    }
  } catch {
    // PID file may not exist or already removed
  }

  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

// Start
server.listen(config.daemonPort, '127.0.0.1', () => {
  console.log(`Daemon listening on http://127.0.0.1:${config.daemonPort}`);
});

if (config.discordRpc) {
  discord.connect().catch((err) => {
    console.error('Initial Discord connection failed:', err);
  });
} else {
  console.log(
    'Discord desktop RPC disabled (discordRpc: false); the Social SDK bridge sends the card',
  );
}
