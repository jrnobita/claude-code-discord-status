<p align="center">
  <img src="./assets/hero-banner.svg" alt="claude-presence" width="900" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/claude-presence"><img src="https://img.shields.io/npm/v/claude-presence?color=5865f2&style=flat-square" alt="npm version" /></a>
  <a href="https://github.com/BrunoJurkovic/claude-presence/actions"><img src="https://img.shields.io/github/actions/workflow/status/BrunoJurkovic/claude-presence/ci.yml?style=flat-square" alt="CI" /></a>
  <a href="https://github.com/BrunoJurkovic/claude-presence/blob/main/LICENSE"><img src="https://img.shields.io/github/license/BrunoJurkovic/claude-presence?style=flat-square" alt="License" /></a>
  <img src="https://img.shields.io/node/v/claude-presence?style=flat-square" alt="Node version" />
</p>

<p align="center">
  Show what Claude Code is doing as a live Discord Rich Presence card.<br/>
  Hooks into Claude Code's lifecycle events and updates your Discord status in real time.
</p>

---

## This fork: live feed

This fork replaces the rotating jokes with a live view of what Claude Code is doing, for whichever session was active most recently:

```
Claude Code
Animation history video prompt                  ← the session's title
Task 3/6 › Wire art into daemon and bridge      ← rotates: task, step, agents, processes, sessions
2:05:09                                         ← time since the session started
```

![Card art](assets/discord/live/preview.gif)

The large image is animated art for what Claude is doing right now: coding, terminal, searching, reading, thinking, agents, starting, idle. It has a pulsing live dot, aurora glow, a rotating light ring, a light sweep and particles. Discord loads it straight from this repo, so you don't need to upload anything. The small image is an animated Claude badge, and a **Get this status** button links here.

The second line rotates every 46 seconds:

| View | Example | Shown for |
| --- | --- | --- |
| Task | `Task 3/6 › Wire art into daemon and bridge` | 12s |
| Live step | `› Editing live.ts · 6 agents · 2 processes · +1 session` | 8s |
| Agents | `6 agents › Explore repo, Review diff, web-fetch +3 more` (agents art) | 10s |
| Processes | `2 processes › npm test, dev server` (terminal art) | 8s |
| Sessions | `3 sessions › Animation history…, Discord status, Thesis` | 8s |

Views with nothing to show are skipped, and the live step shows instead. Lists fit as many names as Discord allows (128 bytes), then count the rest.

- **Task**: the session's task list. That's the desktop app's step list (`update_plan`) or the CLI's TodoWrite.
- **Live step**: the Bash description, the file being edited or read, the search, the agent, or the MCP tool. Bash commands themselves are never shown.
- **Agents / processes**: running subagents and background commands. Hover the large image to see all of them.
- **Sessions**: every running Claude Code session, newest first. Hover the small badge to see them all.
- **Member list**: shows the session title instead of the app name.

Everything is read from Claude Code's own files (session transcripts and `subagents/*.meta.json`), so it also picks up sessions that were already running when the daemon started. The art is rendered by `art/render.mjs` (headless Chrome) from `art/art.html` and packed by `art/build.py`.

> **Privacy:** your Discord friends can see session titles, task lists, Bash step descriptions, agent names, file names and search terms. Set `"display": "classic"` in `~/.claude-presence/config.json` (or `CLAUDE_PRESENCE_DISPLAY=classic`) to go back to the original preset messages.

**Install from this fork**

```bash
git clone https://github.com/jrnobita/claude-code-discord-status.git
cd claude-code-discord-status
npm install && npm run build && npm pack
npm install -g ./claude-code-discord-status-*.tgz
claude-presence setup
```

`GET http://127.0.0.1:19452/presence` returns the exact card the daemon last sent to Discord.

### Without the Discord app open (Social SDK bridge)

`social/` holds an optional bridge that sends the card through the [Discord Social SDK](https://discord.com/developers/docs/discord-social-sdk/overview) over its own connection to Discord, so the card stays on your profile with the Discord desktop app closed. The daemon still builds the card; the bridge polls `GET /presence` and forwards it.

Install the daemon above first, then run the one-liner for your system.

**macOS 12+** (Apple Silicon or Intel):

```bash
curl -fsSL https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.sh | bash
```

**Windows 10/11** (x64 or ARM64), in PowerShell. Not yet tested on a real Windows PC, so please open an issue if it fails:

```powershell
irm https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.ps1 | iex
```

It downloads the ready-built bridge from [Releases](https://github.com/jrnobita/claude-code-discord-status/releases), checks its SHA-256, and installs it. You don't need the SDK, a Discord developer app or build tools. Discord asks you once to connect "Claude Code": click **Authorize**. To remove it:

```bash
curl -fsSL https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.sh | bash -s -- --uninstall
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.ps1))) -Uninstall
```

On Windows the bridge runs without a window, starts at login (from the `HKCU\...\Run` registry key) and logs to `%USERPROFILE%\.claude-presence\social.log`.

The release bundles Discord's signed Social SDK library, distributed as part of this app under the [Discord Social SDK Terms](https://support-dev.discord.com/hc/en-us/articles/30225844245271-Discord-Social-SDK-Terms) (section 2a). The raw SDK is not in this repo, because the terms don't allow sharing it on its own.

<details>
<summary>Build it yourself (Linux, Windows builds, or your own Discord app)</summary>

1. Download the C++ Social SDK from your app's page on [discord.com/developers/applications](https://discord.com/developers/applications) (**Games > Social SDK > Downloads**, after submitting the Getting Started form).
2. Unzip it so that `social/discord_social_sdk/include/discordpp.h` exists.
3. Run `social/install.sh`. For Windows, unzip the SDK's Windows `.lib` and `.dll` files too, then run `brew install zig && social/build-windows.sh` to cross-compile the x64 and ARM64 builds into `social/build/windows-*`.
4. To use your own app instead of the project's "Claude Code" app, run `social/install.sh <your-application-id>`. That app needs the OAuth2 redirect `http://127.0.0.1/callback` with **Public Client** on.

</details>

On first run it asks you to authorize once, in the Discord app or your browser. Tokens are saved to `~/.claude-presence/social-token.json` (mode 600) and refreshed automatically. On macOS it runs as a login agent (`com.claude-presence.social`) and logs to `~/.claude-presence/social.log`. `--login` re-authorizes; `--logout` deletes the saved tokens.

The install sets `"discordRpc": false`, so the daemon stops sending to the desktop app and you get one card.

## Preview

<p align="center">
  <img src="./assets/card-single.svg" alt="Single session card" width="340" />
  &nbsp;&nbsp;
  <img src="./assets/card-multi.svg" alt="Multi-session card" width="340" />
</p>

<p align="center">
  <b>Single session</b> (professional preset) &nbsp;·&nbsp; <b>Multiple sessions</b> (dev-humor preset)
</p>

## Features

- **Live activity updates** — Your Discord card reflects what Claude is doing right now (editing, searching, running commands, thinking)
- **Self-healing daemon** — If the daemon dies (system restart, sleep/wake), it auto-restarts on the next Claude Code session
- **Multi-session support** — Running multiple Claude Code instances? The card escalates with quirky messages and aggregated stats
- **Activity mode detection** — Dominant activity type (coding, terminal, searching, thinking) changes the card icon
- **Rotating tooltips** — Hidden easter eggs on hover, rotating every 5 minutes
- **Auto-reconnect** — Daemon handles Discord RPC disconnects gracefully

## Quick Start

### Prerequisites

- Node.js >= 18
- [jq](https://jqlang.github.io/jq/) (`brew install jq` / `apt install jq`)
- Discord desktop app running
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI installed

### Install & Setup

```bash
npm install -g claude-code-discord-status
claude-presence setup
```

Or try it without installing globally:

```bash
npx claude-code-discord-status setup
```

> **Tip:** The global install (`npm install -g`) is recommended — it puts the CLI on your PATH and keeps files in a stable location. The `npx` approach works for a quick try but relies on npm's cache directory.

Setup will:

1. Create a config at `~/.claude-presence/config.json`
2. Copy the hook script to `~/.claude-presence/` for persistence
3. Add lifecycle hooks to `~/.claude/settings.json`
4. Start the daemon in the background

The daemon auto-restarts when needed — if it gets killed (system restart, sleep/wake), the next Claude Code session brings it back automatically.

## Upgrading from v1.x

```bash
npm install -g claude-code-discord-status@latest
claude-presence doctor --fix
```

Migration is automatic — your config, hooks, and settings are moved to the new `~/.claude-presence/` directory on first run.

## How It Works

<p align="center">
  <img src="./assets/architecture.svg" alt="Architecture diagram" width="800" />
</p>

Two components work together:

1. **Hooks** — Bash scripts fired by Claude Code lifecycle events (session start/end, tool use, prompt submit). They POST updates to the daemon's HTTP API. If the daemon isn't running, the hook auto-starts it.
2. **Daemon** — Background process that holds the Discord RPC connection, tracks all sessions, resolves what to show, and pushes it to Discord.

> See [docs/architecture.md](./docs/architecture.md) for the full deep dive.

## CLI

```bash
claude-presence setup            # Interactive setup wizard
claude-presence status           # Check daemon status and active sessions
claude-presence start -d         # Start daemon in background
claude-presence stop             # Stop the daemon
claude-presence preset [name]    # Change message style
claude-presence doctor            # Diagnose and fix issues
claude-presence doctor --fix     # Auto-fix all issues
claude-presence update           # Update to latest version
claude-presence uninstall        # Remove everything
```

> All commands also work with `npx claude-code-discord-status <command>`.

## Configuration

Config file: `~/.claude-presence/config.json`

| Key | Env Override | Default | Description |
| --- | --- | --- | --- |
| `discordClientId` | `CLAUDE_PRESENCE_CLIENT_ID` | `1472915568930848829` | Discord Application Client ID |
| `daemonPort` | `CLAUDE_PRESENCE_PORT` | `19452` | Local HTTP server port |
| `preset` | `CLAUDE_PRESENCE_PRESET` | `minimal` | Message style preset |

The default client ID works out of the box — it's a public app identifier, not a secret.

> See [docs/setup.md](./docs/setup.md) for all config options, timeouts, and how to use a custom Discord application.

## Message Presets

Choose how your Discord status sounds. Set during setup, or change anytime:

```bash
claude-presence preset            # Interactive selection
claude-presence preset dev-humor   # Set directly
```

| Preset | Style | Example |
| --- | --- | --- |
| `minimal` | Terse, just the facts (default) | _"Coding"_ |
| `professional` | Clean, understated | _"Actively developing"_ |
| `dev-humor` | Classic programmer jokes | _"// TODO: sleep"_ |
| `gen-z` | Quirky, meme-flavored | _"No thoughts just code"_ |
| `chaotic` | Pushing to main, living dangerously | _"Deploying on a Friday"_ |

Override via environment variable:

```bash
export CLAUDE_PRESENCE_PRESET=professional
```

## Multi-Session Fun

When you're running multiple Claude Code sessions, the card gets quirky:

- **2 sessions** — _"Dual-wielding codebases"_, _"Pair programming with myself"_
- **3 sessions** — _"Triple threat detected"_, _"Three-ring circus"_
- **4 sessions** — _"4 parallel universes deep"_, _"One for each brain cell"_
- **5+ sessions** — _"Send help (5 projects)"_, _"Gone feral (6 projects)"_

Plus aggregate stats like `23 edits · 8 cmds · 2h 15m deep` and rotating hover tooltips like _"Technically I'm one Claude in a trenchcoat"_.

> See [docs/multi-session.md](./docs/multi-session.md) for the full message pool and how the resolver works.

## Development

```bash
git clone https://github.com/BrunoJurkovic/claude-presence.git
cd claude-presence
npm install
npm run build
npm test
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

## License

MIT
