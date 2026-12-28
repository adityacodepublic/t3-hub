---
name: t3-hub
description: Receive T3 Code MCP events, call T3 Code MCP tools through one local OAuth session, and keep background watcher scripts running across sessions.
---

# t3-hub

`@gitcodepublic/t3-hub` runs one local daemon on `http://127.0.0.1:4101`. The daemon holds one T3 Code OAuth session in `~/.t3-hub/t3-oauth.json`, streams raw T3 Code MCP events over local SSE, proxies T3 Code MCP tool calls, and keeps registered watcher scripts running outside T3 Code session cleanup.

Register any custom MCP server directly in T3 Code with `t3_mcp_server_update`. Build and store each project in its own folder.

## Discover live T3 Code events and tools

Query the running T3 Code server before writing a watcher or tool call.

```sh
t3-hub discover
t3-hub discover --json
t3 --help
```

`t3-hub discover` calls `events/list` and `tools/list` on your local T3 Code server. It reports the exact event names, tool names, and input schemas that your installed version supports.

For conceptual reading about T3 Code, read [the upstream T3 Code repository](https://github.com/pingdotgg/t3code).

## Use the SDK

Import helpers from `@gitcodepublic/t3-hub`. For exact signatures, option shapes, and return types, read `node_modules/@gitcodepublic/t3-hub/dist/sdk.d.ts`.

- `useT3Event(type, handler, options)` subscribes to a raw T3 event name, an array of names, `"*"`, or a custom event name. `handler` receives `(data, envelope)`. Returns an unsubscribe function.
- `callT3(toolName, args, options)` runs any T3 Code MCP tool through the shared local OAuth session.
- `sendToThread(input, options)` sends a message to a thread (`"auto"`, `"queue"`, or `"restart"`), falling back to `t3 thread send` when OAuth is absent.
- `emitEvent(type, data, options)` broadcasts a custom event to connected `useT3Event` listeners.
- `ensureService(scriptPath, options)` registers and starts a background script from any folder.
- `discoverT3(options)` queries live `events/list` and `tools/list` from the running T3 Code server.
- `getHubStatus(options)` returns daemon health, T3 presence, OAuth state, and registered watchers.
- `startT3Auth(options)` starts the local OAuth flow and returns the authorization URL.

### Process lifecycle rules

When you run a standalone script directly with `node watch.mjs`, `useT3Event` starts the daemon, registers that script with `t3-hub`, and exits so your shell command returns. The daemon then runs the script with `T3_HUB_MANAGED=1`.

Pass `{ foreground: true }` or set `T3_HUB_FOREGROUND=1` when you debug in a terminal or run inside a daemon that you manage yourself.

Keep long-lived `useT3Event` listeners in their own script file, separate from stdio MCP servers. Call `ensureService("./watch.mjs")` from an MCP server if that server needs a background companion.

## Write a standalone watcher

Each watcher manages its own state, persistence, and loop guards.

```js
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

Run `node watch.mjs` once, or run `t3-hub add ./watch.mjs`. Verify that the watcher is running with `t3-hub ls` and inspect its output with `t3-hub logs <id>`.

## CLI commands

Run `t3-hub --help` for the full list of commands and flags. These commands cover common tasks:

- `t3-hub service install`, `uninstall`, `start`, `stop`, `restart`, and `status` manage the cross-OS login boot service (`schtasks` on Windows, `launchd` on macOS, `systemd --user` on Linux).
- `t3-hub status`, `t3-hub start`, and `t3-hub stop` check or control the hub service (and show whether T3 Code is online or in standby).
- `t3-hub auth` starts local T3 OAuth and prints the browser authorization URL.
- `t3-hub ls`, `t3-hub add`, `t3-hub restart <id>`, `t3-hub stop <id>`, and `t3-hub rm <id>` manage registered watchers. Watchers run while T3 Code is online and pause to `standby` when T3 Code closes.
- `t3-hub logs <id>` prints captured stdout and stderr for one watcher.
- `t3-hub events` tails live raw events in your terminal.
- `t3-hub emit` sends a custom test event.
- `t3-hub call` invokes one T3 MCP tool from the shell.
