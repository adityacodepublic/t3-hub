import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsBootTask,
} from "../src/boot-service.mjs";
import { assertLoopbackUrl, isPidAlive, writeJsonFile } from "../src/config.mjs";
import { T3HubDaemon } from "../src/daemon.mjs";
import { callT3, discoverT3, emitEvent, getHubStatus, useT3Event } from "../src/sdk.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SDK_URL = pathToFileURL(path.join(REPO_ROOT, "src", "sdk.mjs")).href;
const CLI_PATH = path.join(REPO_ROOT, "bin", "t3-hub.mjs");

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastErr || new Error(`Timed out after ${timeoutMs}ms`);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("t3-hub high-signal integration tests", () => {
  it("rejects non-loopback URLs and fans out filtered SSE events with replay", async () => {
    assert.throws(() => assertLoopbackUrl("https://evil.example.com/mcp", "T3_MCP_URL"), /Refusing non-local/);
    assert.equal(assertLoopbackUrl("http://127.0.0.1:4101/", "HUB"), "http://127.0.0.1:4101");

    const hubHome = makeTempDir("t3-hub-sse-");
    const port = await getFreePort();
    const daemon = new T3HubDaemon({ hubHome, port, t3McpUrl: "http://127.0.0.1:59999/mcp" });
    await daemon.start();

    const hubUrl = `http://127.0.0.1:${port}`;
    const onlyAlpha = [];
    const allEvents = [];
    let unsubAlpha;
    let unsubAll;

    try {
      unsubAlpha = useT3Event(
        "alpha.ping",
        (data, env) => onlyAlpha.push({ data, type: env.type }),
        { hubUrl, hubHome, foreground: true, autoStart: false },
      );
      unsubAll = useT3Event(
        "*",
        (data, env) => allEvents.push({ data, type: env.type }),
        { hubUrl, hubHome, foreground: true, autoStart: false },
      );

      await waitFor(async () => (await getHubStatus({ hubUrl, autoStart: false })).sseSubscribers >= 1);

      await emitEvent("alpha.ping", { n: 1 }, { hubUrl, autoStart: false });
      await emitEvent("beta.ping", { n: 2 }, { hubUrl, autoStart: false });
      await emitEvent("alpha.ping", { n: 3 }, { hubUrl, autoStart: false });

      await waitFor(() => onlyAlpha.length === 2 && allEvents.length === 3);
      assert.deepEqual(
        onlyAlpha.map((e) => e.data.n),
        [1, 3],
      );
      assert.deepEqual(
        allEvents.map((e) => e.type),
        ["alpha.ping", "beta.ping", "alpha.ping"],
      );

      // Verify ?replay=2 delivers buffered events immediately on a fresh SSE connection.
      const ac = new AbortController();
      const replayRes = await fetch(`${hubUrl}/events?replay=2`, {
        headers: { accept: "text/event-stream" },
        signal: ac.signal,
      });
      const reader = replayRes.body.getReader();
      let text = "";
      while ((text.match(/data:/g) || []).length < 2) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      ac.abort();
      assert.match(text, /beta\.ping/);
      assert.match(text, /"n":3/);
    } finally {
      unsubAlpha?.();
      unsubAll?.();
      await daemon.stop();
      fs.rmSync(hubHome, { recursive: true, force: true });
    }
  });

  it("self-registers a standalone watcher from any folder, delivers events, captures logs, and kills process tree on rm", async () => {
    const hubHome = makeTempDir("t3-hub-svc-");
    const projectDir = makeTempDir("t3-hub-user-project-");
    const port = await getFreePort();
    const hubUrl = `http://127.0.0.1:${port}`;
    const daemon = new T3HubDaemon({ hubHome, port, t3McpUrl: "http://127.0.0.1:59999/mcp" });
    await daemon.start();

    const outFile = path.join(projectDir, "received.ndjson");
    const watcherScript = path.join(projectDir, "turn-counter.mjs");
    fs.writeFileSync(
      watcherScript,
      `import fs from "node:fs";
import { useT3Event } from ${JSON.stringify(SDK_URL)};

let count = 0;
console.log("watcher-booted");
useT3Event("test.turn", (data) => {
  count += 1;
  fs.appendFileSync(${JSON.stringify(outFile)}, JSON.stringify({ count, data }) + "\\n");
  console.log("handled-turn-" + count);
});
`,
      "utf8",
    );

    try {
      // Run watcher script directly as an agent would: it should self-register and exit cleanly.
      const { stderr } = await execFileAsync(process.execPath, [watcherScript], {
        cwd: projectDir,
        env: { ...process.env, T3_HUB_URL: hubUrl, T3_HUB_PORT: String(port), T3_HUB_HOME: hubHome },
        timeout: 10_000,
      });
      assert.match(stderr, /Registered & running live: id="turn-counter"/);

      // Wait until the supervised child prints its boot line (proving SSE startup).
      await waitFor(async () => {
        const res = await fetch(`${hubUrl}/services/turn-counter/logs?lines=20`).then((r) => r.json());
        return /watcher-booted/.test(res.logs || "");
      });

      const svcs = (await fetch(`${hubUrl}/services`).then((r) => r.json())).services;
      assert.equal(svcs.length, 1);
      assert.equal(svcs[0].status, "running");
      const childPid = svcs[0].pid;
      assert.ok(isPidAlive(childPid));

      // Wait for SSE subscriber count to reflect the background watcher.
      await waitFor(async () => (await getHubStatus({ hubUrl, autoStart: false })).sseSubscribers >= 1);

      // Emit 3 events and prove the external script received and persisted all 3.
      for (let i = 1; i <= 3; i++) {
        await emitEvent("test.turn", { turn: i }, { hubUrl, autoStart: false });
      }
      await waitFor(() => {
        if (!fs.existsSync(outFile)) return false;
        const lines = fs.readFileSync(outFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
        return lines.length === 3;
      });
      const rows = fs
        .readFileSync(outFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      assert.deepEqual(
        rows.map((r) => [r.count, r.data.turn]),
        [
          [1, 1],
          [2, 2],
          [3, 3],
        ],
      );

      // Delete service and verify child process is actually terminated.
      const del = await fetch(`${hubUrl}/services/turn-counter`, { method: "DELETE" }).then((r) => r.json());
      assert.equal(del.removed, true);
      await waitFor(() => !isPidAlive(childPid), { timeoutMs: 5000 });
    } finally {
      await daemon.stop();
      fs.rmSync(hubHome, { recursive: true, force: true });
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("refuses to auto-daemonize when invoked inside a stdio MCP server process", async () => {
    const projectDir = makeTempDir("t3-hub-mcp-guard-");
    const fakeMcp = path.join(projectDir, "fake-mcp.mjs");
    fs.writeFileSync(
      fakeMcp,
      `import { useT3Event } from ${JSON.stringify(SDK_URL)};
useT3Event("thread.run_settled", () => {});
`,
      "utf8",
    );

    try {
      const result = await new Promise((resolve) => {
        const child = spawn(process.execPath, [fakeMcp], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, T3CODE_THREAD_ID: "thread-abc", T3CODE_MCP_SERVER: "1", T3_HUB_MANAGED: "" },
          windowsHide: true,
        });
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("exit", (code) => resolve({ code, stderr }));
      });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /cannot auto-daemonize a stdio MCP server/);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("trips crash-loop breaker for flapping watchers and recovers cleanly after fix + restart", async () => {
    const hubHome = makeTempDir("t3-hub-crash-");
    const projectDir = makeTempDir("t3-hub-flappy-");
    const port = await getFreePort();
    const hubUrl = `http://127.0.0.1:${port}`;
    const daemon = new T3HubDaemon({ hubHome, port, t3McpUrl: "http://127.0.0.1:59999/mcp" });
    await daemon.start();

    const flappyScript = path.join(projectDir, "flappy.mjs");
    fs.writeFileSync(flappyScript, `console.error("boom"); process.exit(1);\n`, "utf8");

    try {
      await fetch(`${hubUrl}/services/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "flappy", script: flappyScript }),
      });

      // Wait for crash-loop detection (1s + 2s + 4s + 8s = ~15s worst case; allow 22s).
      const crashed = await waitFor(
        async () => {
          const list = (await fetch(`${hubUrl}/services`).then((r) => r.json())).services;
          return list.find((s) => s.id === "flappy" && s.status === "crashed");
        },
        { timeoutMs: 25_000, intervalMs: 300 },
      );
      assert.equal(crashed.status, "crashed");

      // Fix the script and manually restart — should recover to "running".
      fs.writeFileSync(flappyScript, `console.log("healthy-now"); setInterval(() => {}, 60_000);\n`, "utf8");
      const restarted = await fetch(`${hubUrl}/services/flappy/restart`, { method: "POST" }).then((r) =>
        r.json(),
      );
      assert.equal(restarted.service.status, "running");
      await waitFor(async () => {
        const res = await fetch(`${hubUrl}/services/flappy/logs?lines=20`).then((r) => r.json());
        return /healthy-now/.test(res.logs || "");
      });
    } finally {
      await daemon.stop();
      fs.rmSync(hubHome, { recursive: true, force: true });
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("streams live SEP-3415 events/stream, discovers tools+events, and proxies callT3 against a mock T3 /mcp server", async () => {
    const mockPort = await getFreePort();
    const hubPort = await getFreePort();
    const hubHome = makeTempDir("t3-hub-mockt3-");
    const streamClients = new Map();
    const receivedToolCalls = [];

    // Mock T3 Code /mcp server implementing SEP-3415 events/list + events/stream + StreamableHTTP MCP tools.
    const mockServer = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer mock-token-123") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};

      if (body.method === "events/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              events: [{ name: "thread.run_settled", description: "Mock turn ended" }],
            },
          }),
        );
        return;
      }

      if (body.method === "events/stream") {
        const eventName = body.params?.name;
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/events/active",
            params: { truncated: false, heartbeatMs: 30000, cursor: "boot.0" },
          })}\n\n`,
        );
        streamClients.set(eventName, res);
        req.on("close", () => {
          if (streamClients.get(eventName) === res) streamClients.delete(eventName);
        });
        return;
      }

      // Standard MCP tools/list & tools/call via official StreamableHTTPServerTransport (stateless).
      const mcp = new McpServer({ name: "mock-t3", version: "1.0.0" });
      mcp.registerTool(
        "t3_thread_send",
        {
          description: "Mock send to thread",
          inputSchema: {
            threadId: z.string(),
            message: z.string(),
            mode: z.string().optional(),
          },
        },
        async (args) => {
          receivedToolCalls.push(args);
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, runId: "run-mock-42", threadId: args.threadId }) }],
          };
        },
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      res.on("close", () => {
        transport.close().catch(() => {});
        mcp.close().catch(() => {});
      });
    });

    await new Promise((resolve) => mockServer.listen(mockPort, "127.0.0.1", resolve));

    writeJsonFile(path.join(hubHome, "t3-oauth.json"), {
      accessToken: "mock-token-123",
      tokenType: "Bearer",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const hubUrl = `http://127.0.0.1:${hubPort}`;
    const daemon = new T3HubDaemon({
      hubHome,
      port: hubPort,
      t3McpUrl: `http://127.0.0.1:${mockPort}/mcp`,
    });
    await daemon.start();

    const receivedEvents = [];
    let unsub;
    try {
      await waitFor(() => streamClients.has("thread.run_settled"));

      const disc = await discoverT3({ hubUrl, autoStart: false });
      assert.equal(disc.upstreamDocsRepo, "https://github.com/pingdotgg/t3code");
      assert.equal(disc.events[0].name, "thread.run_settled");
      assert.ok(disc.tools.some((t) => t.name === "t3_thread_send"));

      unsub = useT3Event(
        "thread.run_settled",
        (data, env) => receivedEvents.push({ data, source: env.source, type: env.type }),
        { hubUrl, hubHome, foreground: true, autoStart: false },
      );
      await waitFor(async () => (await getHubStatus({ hubUrl, autoStart: false })).sseSubscribers >= 1);

      // Push a live SEP-3415 event from Mock T3 and verify end-to-end delivery.
      streamClients.get("thread.run_settled").write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/events/event",
          params: {
            eventId: "evt_mock_001",
            name: "thread.run_settled",
            cursor: "boot.1",
            data: { type: "thread.run_settled", threadId: "t-99", runId: "run-99", outcome: "completed" },
          },
        })}\n\n`,
      );

      await waitFor(() => receivedEvents.length === 1);
      assert.equal(receivedEvents[0].source, "t3");
      assert.equal(receivedEvents[0].data.threadId, "t-99");
      assert.equal(receivedEvents[0].data.runId, "run-99");

      // Call t3_thread_send via SDK callT3 and verify round-trip.
      const sendRes = await callT3(
        "t3_thread_send",
        { threadId: "t-99", message: "checkpoint", mode: "queue" },
        { hubUrl, autoStart: false },
      );
      assert.equal(sendRes.runId, "run-mock-42");
      assert.equal(receivedToolCalls.length, 1);
      assert.equal(receivedToolCalls[0].mode, "queue");
    } finally {
      unsub?.();
      for (const r of streamClients.values()) {
        try {
          r.end();
        } catch {}
      }
      await daemon.stop();
      await new Promise((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(hubHome, { recursive: true, force: true });
    }
  });

  it("verifies live t3-hub (:4101), live t3-board (:4100), live T3 discover, CLI --skill, and modern Windows task XML", async () => {
    // 1. CLI --skill prints bundled SKILL.md without needing network or hardcoded local paths.
    const { stdout: skillOut } = await execFileAsync(process.execPath, [CLI_PATH, "--skill"]);
    assert.match(skillOut, /t3-hub discover/);
    assert.match(skillOut, /https:\/\/github\.com\/pingdotgg\/t3code/);
    assert.doesNotMatch(skillOut, /D:\\Adu/);

    // 2. Live t3-hub (:4101) health & live T3 stream.
    const hubHealth = await fetch("http://127.0.0.1:4101/health").then((r) => r.json());
    assert.equal(hubHealth.ok, true);
    assert.equal(hubHealth.t3.oauthConnected, true);
    assert.equal(hubHealth.t3.eventStreamStatus, "live");
    assert.equal(hubHealth.t3.eventStreamMode, "stream");
    assert.ok(hubHealth.sseSubscribers >= 1, "expected t3-board to hold a live SSE subscription on t3-hub");

    // 3. Live t3-hub discover returns real T3 events + real T3 tools + upstream GitHub fallback.
    const liveDiscover = await fetch("http://127.0.0.1:4101/t3/discover").then((r) => r.json());
    assert.equal(liveDiscover.upstreamDocsRepo, "https://github.com/pingdotgg/t3code");
    assert.ok(liveDiscover.events.some((e) => e.name === "thread.run_settled"));
    assert.ok(liveDiscover.tools.some((t) => t.name === "t3_thread_send"));

    // 4. Live callT3 against real T3 server (`t3_project_list`).
    const projects = await callT3("t3_project_list", {}, { hubUrl: "http://127.0.0.1:4101", autoStart: false });
    assert.ok(projects && typeof projects === "object");

    // 5. Live t3-board (:4100) runs via t3-hub with Inspector UI & Board API healthy.
    const boardHealth = await fetch("http://127.0.0.1:4100/health").then((r) => r.json());
    assert.equal(boardHealth.ok, true);
    assert.equal(boardHealth.globalBoardStream, "live");
    assert.equal(boardHealth.t3.viaHub, true);
    assert.equal(boardHealth.t3.oauthConnected, true);
    assert.equal(boardHealth.t3.eventStreamMode, "stream");
    const uiRes = await fetch("http://127.0.0.1:4100/");
    assert.equal(uiRes.status, 200);

    // 6. On Windows, verify scheduled task uses conhost.exe --headless + LogonTrigger (no VBScript / wscript.exe).
    if (process.platform === "win32") {
      const { stdout: xml } = await execFileAsync("schtasks.exe", ["/Query", "/TN", "T3HubDaemon", "/XML"], {
        windowsHide: true,
      });
      assert.match(xml, /conhost\.exe/i);
      assert.match(xml, /--headless/i);
      assert.match(xml, /<LogonTrigger\b/i);
      assert.doesNotMatch(xml, /wscript|\.vbs/i);
    }
  });

  it("uses fs.watch (not polling) to pause/resume watchers when T3 opens, closes, or changes port", async () => {
    const hubHome = makeTempDir("t3-hub-presence-");
    const projectDir = makeTempDir("t3-hub-presence-proj-");
    const runtimeFile = path.join(hubHome, "fake-server-runtime.json");
    const port = await getFreePort();
    const hubUrl = `http://127.0.0.1:${port}`;

    // Deliberately set fallback timer to 30s so any <2s transition MUST come from fs.watch.
    const daemon = new T3HubDaemon({
      hubHome,
      port,
      t3RuntimeFile: runtimeFile,
      followT3: true,
      t3PresenceIntervalMs: 30_000,
    });
    await daemon.start();

    const watcherScript = path.join(projectDir, "presence-watcher.mjs");
    fs.writeFileSync(watcherScript, `console.log("alive"); setInterval(() => {}, 60_000);\n`, "utf8");

    const dummyProcs = [];
    const spawnDummyT3 = () => {
      const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      dummyProcs.push(p);
      return p;
    };

    try {
      // 1. T3 is offline -> registering a watcher puts it in `standby` (not spawned).
      const regRes = await fetch(`${hubUrl}/services/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "pw", script: watcherScript }),
      }).then((r) => r.json());
      assert.equal(regRes.service.status, "standby");
      assert.equal(regRes.service.pid, null);

      const h1 = await getHubStatus({ hubUrl, autoStart: false });
      assert.equal(h1.t3Server.online, false);

      // 2. T3 comes online -> fs.watch detects runtime file immediately (<2s) and starts watcher.
      const t3Proc1 = spawnDummyT3();
      writeJsonFile(runtimeFile, {
        version: 1,
        pid: t3Proc1.pid,
        port: 43210,
        origin: "http://127.0.0.1:43210",
        startedAt: new Date().toISOString(),
      });

      const started = await waitFor(
        async () => {
          const s = (await fetch(`${hubUrl}/services`).then((r) => r.json())).services[0];
          return s?.status === "running" && s.pid ? s : null;
        },
        { timeoutMs: 2500 },
      );
      const firstWatcherPid = started.pid;
      assert.ok(isPidAlive(firstWatcherPid));
      const h2 = await getHubStatus({ hubUrl, autoStart: false });
      assert.equal(h2.t3Server.online, true);
      assert.equal(h2.t3.mcpUrl, "http://127.0.0.1:43210/mcp");

      // 3. T3 exits cleanly (deletes runtime file) -> fs.watch kills watcher & enters standby (<2s).
      t3Proc1.kill("SIGKILL");
      fs.unlinkSync(runtimeFile);
      await waitFor(() => !isPidAlive(t3Proc1.pid));

      await waitFor(
        async () => {
          const s = (await fetch(`${hubUrl}/services`).then((r) => r.json())).services[0];
          return s?.status === "standby" && s.pid === null;
        },
        { timeoutMs: 2500 },
      );
      await waitFor(() => !isPidAlive(firstWatcherPid));

      // 4. T3 restarts on a new port -> fs.watch updates mcpUrl and resumes watcher (<2s).
      const t3Proc2 = spawnDummyT3();
      writeJsonFile(runtimeFile, {
        version: 1,
        pid: t3Proc2.pid,
        port: 43211,
        origin: "http://127.0.0.1:43211",
        startedAt: new Date().toISOString(),
      });

      const resumed = await waitFor(
        async () => {
          const s = (await fetch(`${hubUrl}/services`).then((r) => r.json())).services[0];
          return s?.status === "running" && s.pid ? s : null;
        },
        { timeoutMs: 2500 },
      );
      assert.ok(isPidAlive(resumed.pid));
      assert.notEqual(resumed.pid, firstWatcherPid);
      const h3 = await getHubStatus({ hubUrl, autoStart: false });
      assert.equal(h3.t3.mcpUrl, "http://127.0.0.1:43211/mcp");
    } finally {
      for (const p of dummyProcs) {
        try {
          p.kill("SIGKILL");
        } catch {}
      }
      await daemon.stop();
      fs.rmSync(hubHome, { recursive: true, force: true });
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("renders valid T3-style cross-OS boot service units for Windows, macOS, and Linux", () => {
    const winXml = renderWindowsBootTask({
      program: ["C:\\Program Files\\nodejs\\node.exe", "C:\\app\\daemon.mjs"],
      hubHome: "C:\\Users\\dev\\.t3-hub",
      port: 4101,
      userId: "PC\\dev",
      conhostPath: "C:\\Windows\\System32\\conhost.exe",
    });
    assert.match(winXml, /<LogonTrigger>/);
    assert.match(winXml, /<Interval>PT1M<\/Interval>/);
    assert.match(winXml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
    assert.match(winXml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
    assert.match(winXml, /conhost\.exe/);
    assert.match(winXml, /--headless/);
    assert.doesNotMatch(winXml, /wscript|\.vbs/i);

    const macPlist = renderLaunchdPlist({
      program: ["/usr/local/bin/node", "/opt/t3-hub/src/daemon.mjs"],
      hubHome: "/Users/dev/.t3-hub",
      port: 4101,
      homeDir: "/Users/dev",
      environmentPath: "/opt/homebrew/bin:/usr/bin:/bin",
    });
    assert.match(macPlist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(macPlist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(macPlist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
    assert.match(macPlist, /\/opt\/homebrew\/bin/);

    const linuxUnit = renderSystemdUnit({
      program: ["/usr/bin/node", "/home/dev/100%dir/daemon.mjs"],
      hubHome: "/home/dev/.t3-hub",
      port: 4101,
      logPath: "/home/dev/.t3-hub/boot-service.log",
    });
    assert.match(linuxUnit, /Type=simple/);
    assert.match(linuxUnit, /Restart=always/);
    assert.match(linuxUnit, /WantedBy=default\.target/);
    assert.match(linuxUnit, /100%%dir/);
  });
});
