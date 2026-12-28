#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHubRunning, isHubHealthy } from "../src/bootstrap.mjs";
import { getHubHome, getHubPort, getHubUrl } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
const SKILL_PATH = path.join(PKG_ROOT, "skill", "SKILL.md");

function printHelp() {
  console.log(`t3-hub v${PKG_JSON.version} — shared local T3 Code event stream, OAuth bridge, and watcher keeper

Usage:
  t3-hub --skill                         Print the live bundled SKILL.md for agents
  t3-hub status [--json]                 Show daemon health, T3 OAuth status, and watcher count
  t3-hub auth [--json]                   Start local T3 Code OAuth login and print authorizeUrl
  t3-hub discover [--json]               Query live events/list & tools/list from running T3 Code
  t3-hub ls [--json]                     List managed watcher services
  t3-hub add <script> [--id <name>] [--cmd <runtime>] [--cwd <dir>] [-- <args...>]
                                         Register and start an always-on watcher script
  t3-hub start <id>                      Start a stopped watcher
  t3-hub stop <id>                       Stop and disable a watcher
  t3-hub restart <id>                    Restart a watcher (clears crash-loop pause)
  t3-hub rm <id>                         Stop and unregister a watcher
  t3-hub logs <id> [-n <lines>]          Show captured stdout/stderr for a watcher
  t3-hub events [--type a,b] [--replay N] Live-tail raw T3 & custom events
  t3-hub emit <type> [jsonData]          Emit a custom event onto the Hub stream
  t3-hub call <toolName> [jsonArgs]      Call any T3 Code MCP tool via the shared OAuth session
  t3-hub daemon start|stop               Explicitly start or stop the local daemon
`);
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  let passthrough = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (a === "--json") flags.json = true;
    else if (a === "--skill") flags.skill = true;
    else if (a === "--version" || a === "-v") flags.version = true;
    else if (a === "--help" || a === "-h") flags.help = true;
    else if ((a === "--id" || a === "--cmd" || a === "--cwd" || a === "--type" || a === "--replay" || a === "-n" || a === "--lines") && argv[i + 1]) {
      flags[a.replace(/^-+/, "")] = argv[++i];
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals, passthrough };
}

async function api(endpoint, { method = "GET", body, autoStart = true } = {}) {
  const port = getHubPort();
  const hubHome = getHubHome();
  const hubUrl = getHubUrl(port);

  const run = () =>
    fetch(`${hubUrl}${endpoint}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  let res;
  try {
    res = await run();
  } catch (err) {
    if (!autoStart) throw err;
    const started = await ensureHubRunning({ port, hubHome, hubUrl });
    if (!started) throw new Error(`Could not start t3-hub daemon at ${hubUrl}`);
    res = await run();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${res.status} on ${method} ${endpoint}`);
  }
  return data;
}

async function main() {
  const { flags, positionals, passthrough } = parseFlags(process.argv.slice(2));

  if (flags.skill || positionals[0] === "skill") {
    process.stdout.write(fs.readFileSync(SKILL_PATH, "utf8"));
    return;
  }
  if (flags.version) {
    console.log(PKG_JSON.version);
    return;
  }
  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const cmd = positionals[0];

  switch (cmd) {
    case "status": {
      const data = await api("/health");
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      console.log(`Hub:        ${data.hubUrl} (pid ${data.pid})`);
      console.log(`Home:       ${data.hubHome}`);
      console.log(`T3 MCP:     ${data.t3.mcpUrl}`);
      console.log(`T3 Auth:    ${data.t3.authStatus} (${data.t3.mode})${data.t3.expiresInDays != null ? ` — expires in ${data.t3.expiresInDays}d` : ""}`);
      console.log(`T3 Events:  ${data.t3.eventStreamStatus} (${data.t3.eventStreamMode}, ${data.t3.subscribedEvents.length} types)`);
      console.log(`Watchers:   ${data.services.length} registered (${data.services.filter((s) => s.status === "running").length} running)`);
      if (data.t3.authWarning) console.log(`Warning:    ${data.t3.authWarning}`);
      return;
    }

    case "auth": {
      const data = await api("/api/t3/auth/start", { method: "POST" });
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      console.log("Open this URL in your browser to connect t3-hub to your local T3 Code server:");
      console.log(data.authorizeUrl);
      return;
    }

    case "discover": {
      const data = await api("/t3/discover");
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      console.log(`T3 MCP URL: ${data.mcpUrl}`);
      console.log(`Upstream docs (optional conceptual fallback): ${data.upstreamDocsRepo}`);
      if (data.authWarning) {
        console.log(`\nAuth required: ${data.authWarning}`);
        return;
      }
      console.log(`\nLive T3 Events (${data.events.length}):`);
      for (const ev of data.events) {
        console.log(`  - ${ev.name}${ev.description ? `: ${ev.description}` : ""}`);
      }
      console.log(`\nLive T3 MCP Tools (${data.tools.length}):`);
      for (const t of data.tools) {
        const firstLine = String(t.description || "").split(/\r?\n/)[0].slice(0, 120);
        console.log(`  - ${t.name}${firstLine ? `: ${firstLine}` : ""}`);
      }
      return;
    }

    case "ls":
    case "list": {
      const data = await api("/services");
      if (flags.json) return console.log(JSON.stringify(data.services, null, 2));
      if (data.services.length === 0) {
        console.log("No registered watchers.");
        return;
      }
      for (const s of data.services) {
        console.log(
          `${s.id}  [${s.status}]  pid=${s.pid ?? "-"}  restarts=${s.restarts}  ${s.script}`,
        );
      }
      return;
    }

    case "add": {
      const script = positionals[1];
      if (!script) throw new Error("Usage: t3-hub add <script> [--id <name>] [--cmd <runtime>] [--cwd <dir>]");
      const absScript = path.resolve(flags.cwd || process.cwd(), script);
      const data = await api("/services/register", {
        method: "POST",
        body: {
          script: absScript,
          cwd: flags.cwd ? path.resolve(flags.cwd) : path.dirname(absScript),
          ...(flags.id ? { id: flags.id } : {}),
          ...(flags.cmd ? { cmd: flags.cmd } : {}),
          args: passthrough,
          force: true,
        },
      });
      if (flags.json) return console.log(JSON.stringify(data.service, null, 2));
      console.log(`Started "${data.service.id}" (pid=${data.service.pid}) -> ${data.service.script}`);
      return;
    }

    case "start":
    case "stop":
    case "restart": {
      const id = positionals[1];
      if (!id) throw new Error(`Usage: t3-hub ${cmd} <id>`);
      const data = await api(`/services/${encodeURIComponent(id)}/${cmd}`, { method: "POST" });
      if (flags.json) return console.log(JSON.stringify(data.service, null, 2));
      console.log(`${data.service.id}: ${data.service.status} (pid=${data.service.pid ?? "-"})`);
      return;
    }

    case "rm":
    case "remove": {
      const id = positionals[1];
      if (!id) throw new Error("Usage: t3-hub rm <id>");
      const data = await api(`/services/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      console.log(`Removed "${id}".`);
      return;
    }

    case "logs": {
      const id = positionals[1];
      if (!id) throw new Error("Usage: t3-hub logs <id> [-n <lines>]");
      const lines = Number(flags.n || flags.lines || 50);
      const data = await api(`/services/${encodeURIComponent(id)}/logs?lines=${lines}`);
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      process.stdout.write(data.logs ? `${data.logs}\n` : "(no logs yet)\n");
      return;
    }

    case "events": {
      const port = getHubPort();
      const hubHome = getHubHome();
      const hubUrl = getHubUrl(port);
      await ensureHubRunning({ port, hubHome, hubUrl });
      const qs = new URLSearchParams();
      if (flags.type) qs.set("type", flags.type);
      if (flags.replay) qs.set("replay", flags.replay);
      const url = `${hubUrl}/events${qs.toString() ? `?${qs.toString()}` : ""}`;
      const res = await fetch(url, { headers: { accept: "text/event-stream" } });
      if (!res.ok || !res.body) throw new Error(`Failed to open event stream (${res.status})`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload) console.log(payload);
        }
      }
      return;
    }

    case "emit": {
      const type = positionals[1];
      if (!type) throw new Error("Usage: t3-hub emit <type> [jsonData]");
      const data = positionals[2] ? JSON.parse(positionals[2]) : {};
      const out = await api("/events/emit", { method: "POST", body: { type, data } });
      console.log(JSON.stringify(out.event, null, 2));
      return;
    }

    case "call": {
      const toolName = positionals[1];
      if (!toolName) throw new Error("Usage: t3-hub call <toolName> [jsonArgs]");
      const args = positionals[2] ? JSON.parse(positionals[2]) : {};
      const out = await api("/t3/call", { method: "POST", body: { name: toolName, args } });
      console.log(JSON.stringify(out.result, null, 2));
      return;
    }

    case "daemon": {
      const sub = positionals[1];
      const port = getHubPort();
      const hubHome = getHubHome();
      const hubUrl = getHubUrl(port);
      if (sub === "start") {
        const ok = await ensureHubRunning({ port, hubHome, hubUrl });
        if (!ok) throw new Error(`Failed to start daemon at ${hubUrl}`);
        console.log(`t3-hub daemon running at ${hubUrl}`);
        return;
      }
      if (sub === "stop") {
        if (!(await isHubHealthy(hubUrl))) {
          console.log("t3-hub daemon is not running.");
          return;
        }
        await api("/shutdown", { method: "POST", autoStart: false });
        console.log("t3-hub daemon stopped.");
        return;
      }
      throw new Error("Usage: t3-hub daemon start|stop");
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 't3-hub --help'.`);
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
