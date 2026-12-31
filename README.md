# t3-hub

[![npm version](https://img.shields.io/npm/v/%40gitcodepublic%2Ft3-hub?style=flat-square&color=111)](https://www.npmjs.com/package/@gitcodepublic/t3-hub)
[![node](https://img.shields.io/node/v/%40gitcodepublic%2Ft3-hub?style=flat-square&color=111)](https://nodejs.org)
[![license](https://img.shields.io/github/license/adityacodepublic/t3-hub?style=flat-square&color=111)](LICENSE)

Hooks and background scripts for [T3 Code](https://github.com/pingdotgg/t3code) on macOS, Windows, and Linux.

> T3 Code does not have a plugin or hook system. I wanted a way to react to T3 Code events, run my own background automations, and connect separate local projects and tools (like a task board or custom MCP servers) through one shared setup, so I built `t3-hub`.

It stays running while T3 Code is open, streams live T3 Code events to your scripts, and lets any local script or MCP server call T3 Code tools through one shared login.

## What you can build

- **Turn reminders and guardrails.** Nudge an agent every N turns to run tests, inspect `git diff`, or check a rule across any provider.
- **Event-driven scripts.** Run shell commands, write logs, or send alerts when a turn finishes (`thread.run_settled`), waits for input (`thread.needs_input`), or receives a PR update (`pr.watch_wake`).
- **One shared login for local tools.** Share one local T3 Code OAuth session and live event stream across your scripts and custom MCP servers.

## Install

Requires Node.js 20+ and a local T3 Code installation.

```sh
npm install -g @gitcodepublic/t3-hub
```

For projects that import the SDK:

```sh
npm install @gitcodepublic/t3-hub
```

## Quick start

1. Install the login service so `t3-hub` starts automatically when you sign in.

```sh
t3-hub service install
```

2. Connect `t3-hub` to your local T3 Code server once.

```sh
t3-hub auth
# Open the printed URL in your browser and approve local access.
```

3. See the live events and tools your running T3 Code server supports.

```sh
t3-hub discover
```

4. Check status anytime.

```sh
t3-hub status
```

## Write a watcher

Create a script in any folder:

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

Run `node watch.mjs` once (or `t3-hub add ./watch.mjs`). `t3-hub` registers the script and keeps it running in the background.

```sh
t3-hub ls             # list watchers and status
t3-hub logs watch     # inspect watcher output
t3-hub events         # tail live events in your terminal
t3-hub rm watch       # stop and unregister
```

Set `T3_HUB_FOREGROUND=1` or pass `{ foreground: true }` while debugging in a terminal.

## Use with coding agents

Tell any agent to run `t3-hub --skill` (prints [skill/SKILL.md](skill/SKILL.md)) and `t3-hub discover`. The agent gets the SDK, CLI commands, and the live event and tool schemas from your running T3 Code server.

If a project needs custom MCP tools, build a normal MCP server in that project folder and register it directly in T3 Code with `t3_mcp_server_update`. Call `callT3`, `sendToThread`, or `ensureService` from `@gitcodepublic/t3-hub` inside that server.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/adityacodepublic/t3-hub/main/docs/images/architecture-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/adityacodepublic/t3-hub/main/docs/images/architecture-light.png">
    <img src="https://raw.githubusercontent.com/adityacodepublic/t3-hub/main/docs/images/architecture-light.png" alt="t3-hub architecture diagram" width="100%">
  </picture>
</p>

- **Follows T3 Code automatically.** Watchers start when T3 Code opens and pause to `standby` when T3 Code closes. Set `T3_HUB_FOLLOW_T3=0` to keep watchers running without T3 Code.
- **Raw T3 events and tools.** Passes raw T3 Code events and tool responses straight through to your scripts.
- **Local only.** Runs strictly on loopback (`127.0.0.1:4101`), with state in `~/.t3-hub`.

## SDK

TypeScript declarations are bundled (see [src/sdk.ts](src/sdk.ts)).

| Export | What it does |
| --- | --- |
| `useT3Event(type, handler, options)` | Subscribe to a T3 event name, an array of names, or `"*"`. Returns an unsubscribe function. |
| `callT3(toolName, args, options)` | Call any T3 Code MCP tool using the shared OAuth session. |
| `sendToThread(input, options)` | Send a message to a thread (`"auto"`, `"queue"`, or `"restart"`) with CLI fallback. |
| `emitEvent(type, data, options)` | Broadcast a custom event to connected listeners. |
| `ensureService(scriptPath, options)` | Register and start a background script from any folder. |
| `discoverT3(options)` | Fetch live events and tools from the running T3 Code server. |
| `getHubStatus(options)` | Fetch daemon health, T3 presence, OAuth status, and watchers. |
| `startT3Auth(options)` | Start local T3 Code OAuth and return the authorization URL. |

## CLI

Run `t3-hub --help` for all flags.

| Command | What it does |
| --- | --- |
| `t3-hub --skill` | Print agent instructions. |
| `t3-hub service <install\|uninstall\|start\|stop\|restart\|status>` | Manage OS login auto-start. |
| `t3-hub status` / `start` / `stop` / `restart` | Check or control `t3-hub` (or one watcher when an ID is passed). |
| `t3-hub auth` | Connect local T3 Code OAuth. |
| `t3-hub discover` | List live T3 events and MCP tools. |
| `t3-hub ls` / `add` / `rm` / `logs` | Manage and debug registered watchers. |
| `t3-hub events` / `emit` / `call` | Tail live events, emit test events, or invoke a T3 MCP tool. |

## Environment variables

- `T3_HUB_HOME` sets the state folder (default: `~/.t3-hub`).
- `T3_HUB_PORT` sets the local port (default: `4101`).
- `T3_HUB_FOLLOW_T3=0` keeps watchers running when T3 Code is closed.
- `T3_HUB_FOREGROUND=1` runs `useT3Event` scripts in the foreground.

## License

[MIT](LICENSE)
