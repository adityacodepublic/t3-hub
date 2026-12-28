# t3-hub

[![npm version](https://img.shields.io/npm/v/%40gitcodepublic%2Ft3-hub?style=flat-square&color=111)](https://www.npmjs.com/package/@gitcodepublic/t3-hub)
[![node](https://img.shields.io/node/v/%40gitcodepublic%2Ft3-hub?style=flat-square&color=111)](https://nodejs.org)
[![license](https://img.shields.io/github/license/adityacodepublic/t3-hub?style=flat-square&color=111)](LICENSE)

Hooks, turn reminders, and background scripts for [T3 Code](https://github.com/pingdotgg/t3code) on macOS, Windows, and Linux.

React to finished turns, agent questions, and pull request wakes from any folder without forking T3 Code, and share one local T3 Code login across all your local tools and MCP servers. Eight pure ESM files (~3,200 lines, 33 kB packed, one runtime dependency: `@modelcontextprotocol/sdk`) running on Node.js 20+.

## What you can build with it

- **Turn reminders and guardrails.** Nudge an agent every N turns to run tests, check `git diff`, or review a checklist across any model provider.
- **Event-driven automations.** Run local scripts, write logs, or send alerts when a turn ends (`thread.run_settled`), waits for input (`thread.needs_input`), or gets a PR wake (`pr.watch_wake`).
- **One shared bridge for local tools.** Connect custom MCP servers or sidecar apps (such as `t3-board`) to one local T3 Code OAuth login and live event stream instead of setting up auth in every tool.
- **Automatic lifecycle.** Watchers start automatically when T3 Code opens and pause cleanly to `standby` when T3 Code closes.

```text
  T3 Code Server (/mcp)
    │  1 shared OAuth session + live push events/stream + raw MCP tools
    ▼
  t3-hub daemon (http://127.0.0.1:4101)
    ├── GET  /events        ──▶ SSE fan-out to any subscriber
    ├── POST /t3/call       ──▶ proxy any T3 Code MCP tool
    ├── GET  /t3/discover   ──▶ live events/list + tools/list from T3 Code
    └── process keeper      ──▶ starts watchers when T3 opens, pauses when T3 closes
            │
            ├── /any/folder/turn-watcher.mjs   (imports @gitcodepublic/t3-hub)
            └── /any/folder/your-mcp-tool/     (registered directly in T3 Code)
```

## Install

Requires Node.js 20+ and a local [T3 Code](https://github.com/pingdotgg/t3code) server.

Install the CLI globally:

```sh
npm install -g @gitcodepublic/t3-hub
```

Install the SDK inside a project that imports it:

```sh
npm install @gitcodepublic/t3-hub
```

## Quick start

1. Install the login boot service so `t3-hub` starts quietly on OS login and wakes your watchers whenever T3 Code opens.

```sh
t3-hub service install
# Manager:    schtasks   (launchd on macOS, systemd on Linux)
# Installed:  yes (starts on login)
# Enabled:    yes
# Running:    yes
```

2. Connect `t3-hub` to your local T3 Code server once.

```sh
t3-hub auth
# Open this URL in your browser to connect t3-hub to your local T3 Code server:
# http://127.0.0.1:3773/oauth/authorize?...
```

2. Query the live events and tools supported by your running T3 Code server.

```sh
t3-hub discover
# T3 MCP URL: http://127.0.0.1:3773/mcp
# Upstream docs (optional conceptual fallback): https://github.com/pingdotgg/t3code
#
# Live T3 Events (6):
#   - thread.run_settled: A thread's turn ended: completed, failed, interrupted or cancelled.
#   - thread.needs_input: An agent waits on a person to answer a question or approve an action.
#   ...
# Live T3 MCP Tools (68):
#   - t3_thread_send: ...
```

3. Check daemon health and confirm the push stream is live.

```sh
t3-hub status
# Hub:        http://127.0.0.1:4101 (pid 10292)
# Home:       ~/.t3-hub
# T3 MCP:     http://127.0.0.1:3773/mcp
# T3 Auth:    valid (mcp-oauth)
# T3 Events:  live (stream, 6 types)
# Watchers:   0 registered (0 running)
```

Point any coding agent at `t3-hub` by having it run `t3-hub --skill` (prints [skill/SKILL.md](skill/SKILL.md)).

## Write a watcher anywhere on disk

Put your script in any folder. You do not need to copy files into `t3-hub`.

```js
// watch.mjs
import { useT3Event, callT3 } from "@gitcodepublic/t3-hub";

const sentRuns = new Set();

useT3Event("thread.run_settled", async (ev) => {
	if (ev.outcome !== "completed" || !ev.threadId || sentRuns.has(ev.runId)) {
		return;
	}
	const result = await callT3("t3_thread_send", {
		threadId: ev.threadId,
		message: "Check tests before you continue.",
		mode: "queue",
	});
	if (result?.runId) {
		sentRuns.add(result.runId);
	}
});
```

Run `node watch.mjs` once (or `t3-hub add ./watch.mjs`). `useT3Event` starts the daemon, registers the script, and exits cleanly while `t3-hub` runs the script in the background and restarts it if it crashes.

```sh
t3-hub ls             # watch  [running]  pid=14210  restarts=0  .../watch.mjs
t3-hub logs watch     # captured stdout and stderr
t3-hub events         # live-tail raw events in your terminal
t3-hub rm watch       # stop process tree and unregister
```

Set `T3_HUB_FOREGROUND=1` or pass `{ foreground: true }` to run a script in the foreground without registering it.

> [!IMPORTANT]
> Keep long-lived `useT3Event` listeners in their own script file, separate from stdio MCP servers. Inside a stdio MCP server, call `callT3`, `sendToThread`, or `ensureService("./watch.mjs")`.

## SDK reference

| Export | Behavior |
| --- | --- |
| `useT3Event(type, handler, options)` | Subscribes to a raw T3 event name, an array of names, or `"*"`. Receives `(data, envelope)` and returns an unsubscribe function. |
| `callT3(toolName, args)` | Runs any T3 Code MCP tool through the shared OAuth session. |
| `sendToThread({ threadId, message, mode, clientRequestId })` | Calls `t3_thread_send` (`"auto"`, `"queue"`, or `"restart"`) with local `t3 thread send` CLI fallback. |
| `emitEvent(type, data)` | Broadcasts a custom event to all connected `useT3Event` listeners. |
| `ensureService(scriptPath, options)` | Idempotently registers and starts a background script from any folder. |
| `discoverT3()` | Queries live `events/list` and `tools/list` from the running T3 Code server. |

## CLI reference

Run `t3-hub --help` for all flags.

| Command | Behavior |
| --- | --- |
| `t3-hub --skill` | Print the bundled agent instructions. |
| `t3-hub service <install\|uninstall\|start\|stop\|restart\|status>` | Manage the cross-OS login boot service (`schtasks`, `launchd`, or `systemd --user`). |
| `t3-hub status [--json]` | Show daemon health, boot service, T3 online/standby state, OAuth, and watchers. |
| `t3-hub start\|stop\|restart [watcherId]` | Control the hub service (or one watcher when an ID is passed). |
| `t3-hub auth` | Start local T3 OAuth and print the authorization URL. |
| `t3-hub discover [--json]` | Query live T3 events and tools from the running server. |
| `t3-hub ls [--json]` | List registered watchers, PIDs, status (`running`, `standby`, `stopped`, `crashed`), and restarts. |
| `t3-hub add <script> [--id name] [--cmd bin]` | Register and start a watcher script. |
| `t3-hub rm <id>` | Stop and unregister a watcher. |
| `t3-hub logs <id> [-n 50]` | Print captured stdout and stderr for a watcher. |
| `t3-hub events [--type a,b] [--replay N]` | Live-tail raw T3 and custom events. |
| `t3-hub emit <type> [json]` | Emit a custom test event. |
| `t3-hub call <tool> [json]` | Invoke any T3 Code MCP tool from the shell. |

## How it compares with T3 Workflows

| Capability | T3 Workflows (`~/.t3/workflows`) | `t3-hub` |
| --- | --- | --- |
| Durable multi-stage pipelines (schedules, webhooks, issues, PRs) | Built in | Not its job |
| React to `thread.run_settled` and other live thread milestones | Not supported | Real-time push via `events/stream` |
| Share one local T3 OAuth session across local tools and scripts | Internal only | Shared across any script or MCP server |
| Run lightweight background watchers in any project folder | Not supported | Built-in process keeper |

Use T3 Workflows for durable multi-step pipelines triggered by timers, webhooks, issues, or pull requests. Use `t3-hub` when you need live thread milestones, shared local T3 OAuth, or always-on background watchers.

## Design choices

- **Raw events and live discovery.** `t3-hub` passes T3 Code events and tool results straight through without inventing turn counters or rule engines. Each watcher owns its own state and guards. `t3-hub discover` queries the running server so docs never drift across T3 Code upgrades.
- **No MCP tool hosting.** Register custom MCP servers directly in T3 Code with `t3_mcp_server_update`.
- **T3-presence lifecycle.** By default (`T3_HUB_FOLLOW_T3=1`), `t3-hub` watches `~/.t3/userdata` with non-recursive `fs.watch` plus instant `events/stream` disconnect detection and a 30-second safety sweep. Registered watchers start automatically when T3 Code opens (and track T3 port changes), and pause cleanly to `standby` when T3 Code exits.
- **Cross-OS login boot service.** `t3-hub service install` mirrors T3 Code's own `bootService.ts`: Windows Task Scheduler with `conhost.exe --headless` plus `<LogonTrigger>` and a 1-minute `IgnoreNew` watchdog (no VBScript and no blank console window), `launchd` LaunchAgent on macOS, and `systemd --user` on Linux.
- **Crash-loop protection.** Managed watchers restart with exponential backoff and pause as `crashed` after 5 exits in 30 seconds until you run `t3-hub restart <id>`.
- **Loopback only.** Both the daemon (`127.0.0.1:4101`) and T3 client reject non-loopback URLs. State stays in `~/.t3-hub` with `0600` permissions on `t3-oauth.json` on POSIX.

## Environment variables

- `T3_HUB_HOME` overrides the state directory (default: `~/.t3-hub`).
- `T3_HUB_PORT` overrides the loopback port (default: `4101`).
- `T3_HUB_URL` overrides the full loopback daemon URL for SDK and CLI clients.
- `T3_MCP_URL` overrides T3 Code `/mcp` detection (default: `~/.t3/userdata/server-runtime.json`).
- `T3_CLI_PATH` overrides the `t3` binary path used for CLI fallback.
- `T3_HUB_FOLLOW_T3=0` keeps watchers running even when T3 Code is closed (default follows T3 online/offline presence).
- `T3_HUB_FOREGROUND=1` keeps `useT3Event` scripts in the foreground.

## Tests

```sh
npm test
```

## License

[MIT](LICENSE)
