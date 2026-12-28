#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BootServiceStatus,
  getBootServiceStatus,
  installBootService,
  restartBootService,
  startBootService,
  stopBootService,
  uninstallBootService,
} from "../src/boot-service.ts";
import { ensureHubRunning, isHubHealthy } from "../src/bootstrap.ts";
import { getHubHome, getHubPort, getHubUrl } from "../src/config.ts";
import type { HubStatus } from "../src/daemon.ts";
import type { StartT3AuthResult } from "../src/sdk.ts";
import type { ServiceInfo } from "../src/supervisor.ts";
import type { T3DiscoverResult } from "../src/t3-client.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Bundled CLI lives at <pkg>/dist/cli.js
const PKG_ROOT = path.resolve(__dirname, "..");
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")) as {
  version: string;
};
const SKILL_PATH = path.join(PKG_ROOT, "skill", "SKILL.md");

interface ParsedFlags {
  json?: boolean;
  skill?: boolean;
  version?: boolean;
  help?: boolean;
  id?: string;
  cmd?: string;
  cwd?: string;
  type?: string;
  replay?: string;
  n?: string;
  lines?: string;
  [key: string]: string | boolean | undefined;
}

function printHelp(): void {
  console.log(`t3-hub v${PKG_JSON.version} — shared local T3 Code event stream, OAuth bridge, and watcher keeper

Usage:
  t3-hub --skill                         Print the live bundled SKILL.md for agents
  t3-hub status [--json]                 Show daemon health, boot service, T3 status, and watchers
  t3-hub start [watcherId]               Start the hub service (or a specific watcher if ID given)
  t3-hub stop [watcherId]                Stop the hub service (or a specific watcher if ID given)
  t3-hub restart [watcherId]             Restart the hub service (or a specific watcher if ID given)
  t3-hub service <install|uninstall|start|stop|restart|status> [--json]
                                         Manage cross-OS login boot service (Task Scheduler / launchd / systemd)
  t3-hub auth [--json]                   Start local T3 Code OAuth login and print authorizeUrl
  t3-hub discover [--json]               Query live events/list & tools/list from running T3 Code
  t3-hub ls [--json]                     List managed watcher services
  t3-hub add <script> [--id <name>] [--cmd <runtime>] [--cwd <dir>] [-- <args...>]
                                         Register and start an always-on watcher script
  t3-hub rm <id>                         Stop and unregister a watcher
  t3-hub logs <id> [-n <lines>]          Show captured stdout/stderr for a watcher
  t3-hub events [--type a,b] [--replay N] Live-tail raw T3 & custom events
  t3-hub emit <type> [jsonData]          Emit a custom event onto the Hub stream
  t3-hub call <toolName> [jsonArgs]      Call any T3 Code MCP tool via the shared OAuth session
`);
}

function parseFlags(argv: string[]): {
  flags: ParsedFlags;
  positionals: string[];
  passthrough: string[];
} {
  const flags: ParsedFlags = {};
  const positionals: string[] = [];
  let passthrough: string[] = [];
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
    else if (
      (a === "--id" ||
        a === "--cmd" ||
        a === "--cwd" ||
        a === "--type" ||
        a === "--replay" ||
        a === "-n" ||
        a === "--lines") &&
      argv[i + 1]
    ) {
      flags[a.replace(/^-+/, "")] = argv[++i];
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals, passthrough };
}

async function api<T = Record<string, any>>(
  endpoint: string,
  {
    method = "GET",
    body,
    autoStart = true,
  }: { method?: string; body?: unknown; autoStart?: boolean } = {},
): Promise<T> {
  const port = getHubPort();
  const hubHome = getHubHome();
  const hubUrl = getHubUrl(port);

  const run = () =>
    fetch(`${hubUrl}${endpoint}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  let res: Response;
  try {
    res = await run();
  } catch (err) {
    if (!autoStart) throw err;
    const started = await ensureHubRunning({ port, hubHome, hubUrl });
    if (!started) throw new Error(`Could not start t3-hub daemon at ${hubUrl}`);
    res = await run();
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${res.status} on ${method} ${endpoint}`);
  }
  return data as T;
}

function formatServiceStatus(st: BootServiceStatus): string {
  const lines = [
    `Manager:    ${st.kind}`,
    `Installed:  ${st.installed ? "yes" : "no"}${st.logonTrigger ? " (starts on login)" : ""}`,
    `Enabled:    ${st.enabled ? "yes" : "no"}`,
    `Running:    ${st.running ? "yes" : "no"}`,
  ];
  if (st.unitPath) lines.push(`Unit path:  ${st.unitPath}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { flags, positionals, passthrough } = parseFlags(process.argv.slice(2));

  if (flags.skill) {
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
  const port = getHubPort();
  const hubHome = getHubHome();
  const hubUrl = getHubUrl(port);

  switch (cmd) {
    case "status": {
      const boot = await getBootServiceStatus({ hubHome, port, hubUrl });
      const running = await isHubHealthy(hubUrl);
      if (!running) {
        const out = { ok: false, running: false, hubUrl, hubHome, bootService: boot };
        if (flags.json) return console.log(JSON.stringify(out, null, 2));
        console.log(`Hub:        stopped (${hubUrl})`);
        console.log(
          `Boot svc:   ${boot.installed ? `${boot.kind} (${boot.enabled ? "enabled" : "disabled"})` : "not installed (run 't3-hub service install')"}`,
        );
        return;
      }
      const data = await api<HubStatus>("/health", { autoStart: false });
      const merged = { ...data, bootService: boot };
      if (flags.json) return console.log(JSON.stringify(merged, null, 2));
      const t3Srv = data.t3Server?.online
        ? `online (pid ${data.t3Server.pid ?? "-"}, ${data.t3Server.origin})`
        : `offline (standby — watchers paused)`;
      const runningCount = data.services.filter((s) => s.status === "running").length;
      const standbyCount = data.services.filter((s) => s.status === "standby").length;
      console.log(`Hub:        ${data.hubUrl} (pid ${data.pid})`);
      console.log(`Home:       ${data.hubHome}`);
      console.log(
        `Boot svc:   ${boot.installed ? `${boot.kind} (${boot.enabled ? "enabled" : "disabled"}${boot.logonTrigger ? ", starts on login" : ""})` : "not installed (run 't3-hub service install')"}`,
      );
      console.log(`T3 Server:  ${t3Srv}`);
      console.log(`T3 MCP:     ${data.t3.mcpUrl}`);
      console.log(
        `T3 Auth:    ${data.t3.authStatus} (${data.t3.mode})${data.t3.expiresInDays != null ? ` — expires in ${data.t3.expiresInDays}d` : ""}`,
      );
      console.log(
        `T3 Events:  ${data.t3.eventStreamStatus} (${data.t3.eventStreamMode}, ${data.t3.subscribedEvents.length} types)`,
      );
      console.log(
        `Watchers:   ${data.services.length} registered (${runningCount} running${standbyCount ? `, ${standbyCount} standby` : ""})`,
      );
      if (data.t3.authWarning) console.log(`Warning:    ${data.t3.authWarning}`);
      return;
    }

    case "service": {
      const sub = positionals[1] || "status";
      let result: BootServiceStatus;
      if (sub === "install") result = await installBootService({ hubHome, port, hubUrl });
      else if (sub === "uninstall") result = await uninstallBootService({ hubHome, port, hubUrl });
      else if (sub === "start") result = await startBootService({ hubHome, port, hubUrl });
      else if (sub === "stop") result = await stopBootService({ hubHome, port, hubUrl });
      else if (sub === "restart") result = await restartBootService({ hubHome, port, hubUrl });
      else if (sub === "status") result = await getBootServiceStatus({ hubHome, port, hubUrl });
      else throw new Error("Usage: t3-hub service <install|uninstall|start|stop|restart|status>");
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(formatServiceStatus(result));
      return;
    }

    case "auth": {
      const data = await api<StartT3AuthResult>("/api/t3/auth/start", { method: "POST" });
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      console.log("Open this URL in your browser to connect t3-hub to your local T3 Code server:");
      console.log(data.authorizeUrl);
      return;
    }

    case "discover": {
      const data = await api<T3DiscoverResult>("/t3/discover");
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

    case "ls": {
      const data = await api<{ ok: true; services: ServiceInfo[] }>("/services");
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
      if (!script) {
        throw new Error("Usage: t3-hub add <script> [--id <name>] [--cmd <runtime>] [--cwd <dir>]");
      }
      const absScript = path.resolve(flags.cwd || process.cwd(), script);
      const data = await api<{ ok: true; service: ServiceInfo }>("/services/register", {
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
      console.log(
        `${data.service.status === "standby" ? "Registered (standby until T3 Code opens)" : "Started"} "${data.service.id}" (pid=${data.service.pid ?? "-"}) -> ${data.service.script}`,
      );
      return;
    }

    case "start":
    case "stop":
    case "restart": {
      const id = positionals[1];
      if (!id) {
        const result =
          cmd === "start"
            ? await startBootService({ hubHome, port, hubUrl })
            : cmd === "stop"
              ? await stopBootService({ hubHome, port, hubUrl })
              : await restartBootService({ hubHome, port, hubUrl });
        if (flags.json) return console.log(JSON.stringify(result, null, 2));
        console.log(formatServiceStatus(result));
        return;
      }
      const data = await api<{ ok: true; service: ServiceInfo }>(
        `/services/${encodeURIComponent(id)}/${cmd}`,
        { method: "POST" },
      );
      if (flags.json) return console.log(JSON.stringify(data.service, null, 2));
      console.log(`${data.service.id}: ${data.service.status} (pid=${data.service.pid ?? "-"})`);
      return;
    }

    case "rm": {
      const id = positionals[1];
      if (!id) throw new Error("Usage: t3-hub rm <id>");
      const data = await api<{ ok: true; removed: true; id: string }>(
        `/services/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      console.log(`Removed "${id}".`);
      return;
    }

    case "logs": {
      const id = positionals[1];
      if (!id) throw new Error("Usage: t3-hub logs <id> [-n <lines>]");
      const lines = Number(flags.n || flags.lines || 50);
      const data = await api<{ ok: true; id: string; logs: string }>(
        `/services/${encodeURIComponent(id)}/logs?lines=${lines}`,
      );
      if (flags.json) return console.log(JSON.stringify(data, null, 2));
      process.stdout.write(data.logs ? `${data.logs}\n` : "(no logs yet)\n");
      return;
    }

    case "events": {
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
      const out = await api<{ ok: true; event: unknown }>("/events/emit", {
        method: "POST",
        body: { type, data },
      });
      console.log(JSON.stringify(out.event, null, 2));
      return;
    }

    case "call": {
      const toolName = positionals[1];
      if (!toolName) throw new Error("Usage: t3-hub call <toolName> [jsonArgs]");
      const args = positionals[2] ? JSON.parse(positionals[2]) : {};
      const out = await api<{ ok: true; result: unknown }>("/t3/call", {
        method: "POST",
        body: { name: toolName, args },
      });
      console.log(JSON.stringify(out.result, null, 2));
      return;
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 't3-hub --help'.`);
  }
}

main().catch((err) => {
  console.error((err as Error)?.message || err);
  process.exit(1);
});
