import { readFileSync, existsSync } from 'node:fs';
import type { AppConfig, DisplayMode } from './types.js';
import {
  CONFIG_FILE,
  DEFAULT_DISCORD_CLIENT_ID,
  DEFAULT_PORT,
  STALE_CHECK_INTERVAL,
  IDLE_TIMEOUT,
  REMOVE_TIMEOUT,
} from './constants.js';

interface ConfigFile {
  discordClientId?: string;
  daemonPort?: number;
  staleCheckInterval?: number;
  idleTimeout?: number;
  removeTimeout?: number;
  updateCheck?: boolean;
  preset?: string;
  display?: string;
  discordRpc?: boolean;
}

function parseDisplay(value: string | undefined): DisplayMode | undefined {
  return value === 'live' || value === 'classic' ? value : undefined;
}

export function loadConfig(): AppConfig {
  let fileConfig: ConfigFile = {};

  if (existsSync(CONFIG_FILE)) {
    try {
      const raw = readFileSync(CONFIG_FILE, 'utf-8');
      fileConfig = JSON.parse(raw) as ConfigFile;
    } catch {
      // Ignore invalid config file, use defaults
    }
  }

  const updateCheckEnv =
    process.env.CLAUDE_PRESENCE_UPDATE_CHECK ?? process.env.CLAUDE_DISCORD_UPDATE_CHECK;
  const updateCheck =
    updateCheckEnv !== undefined ? updateCheckEnv !== '0' : (fileConfig.updateCheck ?? true);

  return {
    discordClientId:
      process.env.CLAUDE_PRESENCE_CLIENT_ID ??
      process.env.CLAUDE_DISCORD_CLIENT_ID ??
      fileConfig.discordClientId ??
      DEFAULT_DISCORD_CLIENT_ID,
    daemonPort: process.env.CLAUDE_PRESENCE_PORT
      ? parseInt(process.env.CLAUDE_PRESENCE_PORT, 10)
      : process.env.CLAUDE_DISCORD_PORT
        ? parseInt(process.env.CLAUDE_DISCORD_PORT, 10)
        : (fileConfig.daemonPort ?? DEFAULT_PORT),
    staleCheckInterval: fileConfig.staleCheckInterval ?? STALE_CHECK_INTERVAL,
    idleTimeout: fileConfig.idleTimeout ?? IDLE_TIMEOUT,
    removeTimeout: fileConfig.removeTimeout ?? REMOVE_TIMEOUT,
    updateCheck,
    preset:
      process.env.CLAUDE_PRESENCE_PRESET ??
      process.env.CLAUDE_DISCORD_PRESET ??
      fileConfig.preset ??
      'minimal',
    display:
      parseDisplay(process.env.CLAUDE_PRESENCE_DISPLAY) ??
      parseDisplay(fileConfig.display) ??
      'live',
    discordRpc:
      process.env.CLAUDE_PRESENCE_DISCORD_RPC !== undefined
        ? process.env.CLAUDE_PRESENCE_DISCORD_RPC !== '0'
        : (fileConfig.discordRpc ?? true),
  };
}
