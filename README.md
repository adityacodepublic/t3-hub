# @gitcodepublic/t3-hub

A local daemon, SDK, and CLI that shares one T3 Code OAuth session and live MCP event stream across every script and tool on your machine. It has one runtime dependency (`@modelcontextprotocol/sdk`), runs on Node.js 20+, and works on Windows, macOS, and Linux.

T3 Code kills stdio MCP servers when a session disconnects, and its built-in Workflows only trigger on timers, webhooks, issues, and pull requests. `t3-hub` stays alive outside T3 Code's session reaper, streams every raw T3 MCP event over local SSE, proxies raw T3 MCP tool calls, and supervises watcher scripts stored in any folder.

## Install

```sh
npm install -g @gitcodepublic/t3-hub
```

To use the SDK inside a project:

```sh
npm install @gitcodepublic/t3-hub
```

## Quick start

1. Connect `t3-hub` to your local T3 Code server once.

```sh
t3-hub auth
# Open the printed authorizeUrl in your browser and approve local access.
```

2. Inspect the live events and MCP tools your running T3 Code server supports.

```sh
t3-hub discover
# Live T3 Events (6):
#   - thread.run_settled: A thread's turn ended: completed, failed, interrupted or cancelled.
#   ...
# Live T3 MCP Tools (68):
#   - t3_thread_send: ...
```

3. Verify the daemon and live push stream are up.

```sh
t3-hub status
# Hub:        http://127.0.0.1:4101 (pid 8308)
# T3 Auth:    valid (mcp-oauth)
# T3 Events:  live (stream, 6 types)
```

Print the agent instructions at any time with `t3-hub --skill`.

## Write a watcher anywhere on disk

Create a script in any project folder. You do not need to place files inside `t3-hub`.

```js
import { useT3Event, callT3 } from "@gitcodepublic/t3-hub";

useT3Event("thread.run_settled", async (ev) => {
	console.log("Turn ended:", ev.threadId, ev.runId, ev.outcome);
});
```

Run `node watch.mjs` once (or `t3-hub add ./watch.mjs`). `t3-hub` registers the script, runs it in the background outside T3 Code's session cleanup, and restarts it if it crashes.

```sh
t3-hub ls             # list running watchers
t3-hub logs watch     # view captured stdout and stderr
t3-hub events         # tail live raw events
t3-hub rm watch       # stop and unregister the watcher
```

To debug in the foreground without registering, set `T3_HUB_FOREGROUND=1`.

## Design choices

- **Raw T3 events and tools.** `t3-hub` does not invent turn counters, rule engines, or custom event schemas. Call `t3-hub discover` to read live schemas from your running T3 Code server, and see [the T3 Code repository](https://github.com/pingdotgg/t3code) for conceptual docs.
- **No MCP tool hosting.** Register any custom MCP server directly in T3 Code with `t3_mcp_server_update`. Use `callT3` or `sendToThread` from `@gitcodepublic/t3-hub` inside your tools when they need T3 access.
- **Cross-OS process isolation.** The daemon starts via Windows Task Scheduler with `conhost.exe --headless` (no VBScript and no console window flash), `systemd-run --user` outside T3 Code's agent slice on Linux, and detached spawn with `T3CODE_AGENT_SCOPE_UNIT` stripped on macOS.
- **Loopback only.** Both the daemon (`127.0.0.1:4101`) and the T3 client reject non-loopback URLs. State lives in `~/.t3-hub` (override with `T3_HUB_HOME`), with `0600` permissions on `t3-oauth.json` on POSIX.

## Environment variables

- `T3_HUB_HOME` overrides the state directory (default: `~/.t3-hub`).
- `T3_HUB_PORT` overrides the loopback port (default: `4101`).
- `T3_MCP_URL` overrides T3 Code `/mcp` detection (default: `~/.t3/userdata/server-runtime.json`).
- `T3_CLI_PATH` overrides the `t3` binary path used for CLI fallback.
- `T3_HUB_FOREGROUND=1` keeps `useT3Event` scripts in the foreground.

## License

MIT
