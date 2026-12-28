import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendLog,
  assertLoopbackUrl,
  detectT3McpUrl,
  ensureDir,
  getHubHome,
  getHubPort,
  getT3RuntimeFilePath,
  isPidAlive,
  readLiveT3Runtime,
} from "./config.ts";
import type { BootServiceStatus } from "./boot-service.ts";
import { type RegisterServiceInput, type ServiceInfo, ServiceSupervisor } from "./supervisor.ts";
import { type HubEventEnvelope, LocalT3Client, type T3ClientStatus } from "./t3-client.ts";

const MAX_RECENT_EVENTS = 200;

export interface T3ServerState {
  online: boolean;
  pid: number | null;
  origin: string | null;
  port: number | null;
  startedAt?: string | null;
  reason?: string;
  mode: "follow-t3" | "always-on";
}

export interface HubStatus {
  ok: true;
  pid: number;
  hubUrl: string;
  hubHome: string;
  followT3: boolean;
  t3Server: T3ServerState;
  t3: T3ClientStatus;
  sseSubscribers: number;
  services: ServiceInfo[];
  bootService?: BootServiceStatus;
}

export interface T3HubDaemonOptions {
  hubHome?: string;
  port?: number;
  t3McpUrl?: string;
  t3RuntimeFile?: string;
  followT3?: boolean;
  t3PresenceIntervalMs?: number;
}

interface SseClient {
  res: http.ServerResponse;
  types: Set<string> | null;
}

function parseArgs(argv: string[]): T3HubDaemonOptions {
  const opts: T3HubDaemonOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--home" && argv[i + 1]) opts.hubHome = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === "--t3-mcp-url" && argv[i + 1]) opts.t3McpUrl = argv[++i];
    else if (a === "--t3-runtime-file" && argv[i + 1]) opts.t3RuntimeFile = argv[++i];
    else if (a === "--no-follow-t3") opts.followT3 = false;
    else if (a === "--follow-t3") opts.followT3 = true;
  }
  return opts;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, any>);
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${(err as Error).message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

export class T3HubDaemon {
  hubHome: string;
  port: number;
  host = "127.0.0.1";
  hubUrl: string;
  pidFile: string;
  logFile: string;
  t3RuntimeFile?: string;
  t3PresenceIntervalMs: number;
  followT3: boolean;
  t3: LocalT3Client;
  supervisor: ServiceSupervisor;
  t3Server: T3ServerState;

  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private presenceDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private runtimeWatcher: fs.FSWatcher | null = null;
  private presenceBusy = false;
  private presencePending = false;

  private sseClients = new Set<SseClient>();
  private recentEvents: HubEventEnvelope[] = [];
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private server: http.Server | null = null;

  constructor({
    hubHome,
    port,
    t3McpUrl,
    t3RuntimeFile,
    followT3,
    t3PresenceIntervalMs = 30_000,
  }: T3HubDaemonOptions = {}) {
    this.hubHome = getHubHome(hubHome);
    this.port = getHubPort(port);
    this.hubUrl = `http://${this.host}:${this.port}`;
    this.pidFile = path.join(this.hubHome, "hub.pid");
    this.logFile = path.join(this.hubHome, "hub.log");

    this.t3RuntimeFile = t3RuntimeFile;
    this.t3PresenceIntervalMs = t3PresenceIntervalMs;
    // Follow T3 Code's online/offline presence by default unless an explicit mock/static t3McpUrl
    // was supplied (without a runtime file) or T3_HUB_FOLLOW_T3=0 was set.
    this.followT3 =
      followT3 !== undefined
        ? Boolean(followT3)
        : process.env.T3_HUB_FOLLOW_T3 === "0"
          ? false
          : !(Boolean(t3McpUrl) && !t3RuntimeFile);

    const resolvedMcpUrl = t3McpUrl
      ? assertLoopbackUrl(t3McpUrl, "t3McpUrl")
      : detectT3McpUrl();

    this.t3 = new LocalT3Client({
      hubHome: this.hubHome,
      hubUrl: this.hubUrl,
      mcpUrl: resolvedMcpUrl,
    });
    this.supervisor = new ServiceSupervisor({
      hubHome: this.hubHome,
      hubUrl: this.hubUrl,
    });

    this.t3Server = this.followT3
      ? { online: false, pid: null, origin: null, port: null, mode: "follow-t3" }
      : {
          online: true,
          pid: null,
          origin: new URL(resolvedMcpUrl).origin,
          port: Number(new URL(resolvedMcpUrl).port || 3773),
          mode: "always-on",
        };
  }

  private _schedulePresenceSync(delayMs = 100): void {
    if (!this.followT3) return;
    if (this.presenceDebounceTimer) clearTimeout(this.presenceDebounceTimer);
    this.presenceDebounceTimer = setTimeout(() => {
      this.presenceDebounceTimer = null;
      this._syncT3Presence().catch(() => {});
    }, delayMs);
  }

  private _ensureRuntimeDirWatch(): void {
    if (!this.followT3 || this.runtimeWatcher) return;
    const runtimeFile = getT3RuntimeFilePath(this.t3RuntimeFile);
    const runtimeDir = path.dirname(runtimeFile);
    const targetName = path.basename(runtimeFile).toLowerCase();
    if (!fs.existsSync(runtimeDir)) return;
    try {
      const watcher = fs.watch(runtimeDir, { persistent: false }, (_eventType, filename) => {
        if (!filename || String(filename).toLowerCase().includes(targetName)) {
          this._schedulePresenceSync(100);
        }
      });
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {}
        if (this.runtimeWatcher === watcher) {
          this.runtimeWatcher = null;
        }
      });
      this.runtimeWatcher = watcher;
    } catch {
      this.runtimeWatcher = null;
    }
  }

  private async _syncT3Presence(): Promise<void> {
    if (!this.followT3) return;
    if (this.presenceBusy) {
      this.presencePending = true;
      return;
    }
    this.presenceBusy = true;
    try {
      this._ensureRuntimeDirWatch();
      const live = readLiveT3Runtime(this.t3RuntimeFile);
      if (live.online) {
        const wasOffline = !this.t3Server.online;
        const portChanged = this.t3.mcpUrl !== live.mcpUrl;
        this.t3Server = {
          online: true,
          pid: live.pid,
          origin: live.origin,
          port: live.port,
          startedAt: live.startedAt,
          mode: "follow-t3",
        };
        if (portChanged) {
          await this.t3.setMcpUrl(live.mcpUrl);
          appendLog(this.logFile, `T3 Code detected at ${live.origin} (pid ${live.pid}).`);
        }
        if (wasOffline) {
          appendLog(this.logFile, `T3 Code online (pid ${live.pid}, ${live.origin}); resuming watchers.`);
          this.t3.reloadAuthFromDisk();
          this.t3.startEventStream();
          await this.supervisor.resumeAllForT3Online();
        }
      } else {
        const wasOnline = this.t3Server.online;
        this.t3Server = {
          online: false,
          pid: null,
          origin: null,
          port: null,
          reason: live.reason,
          mode: "follow-t3",
        };
        if (wasOnline || !this.supervisor.t3Paused) {
          if (wasOnline) {
            appendLog(this.logFile, `T3 Code offline (${live.reason}); pausing watchers to standby.`);
          }
          this.t3.stopEventStream();
          await this.supervisor.pauseAllForT3Offline();
        }
      }
    } finally {
      this.presenceBusy = false;
      if (this.presencePending) {
        this.presencePending = false;
        this._schedulePresenceSync(50);
      }
    }
  }

  private _broadcastEvent(envelope: HubEventEnvelope): void {
    this.recentEvents.push(envelope);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
    }
    const frame = `event: hub\ndata: ${JSON.stringify(envelope)}\n\n`;
    for (const client of this.sseClients) {
      if (client.types && !client.types.has(envelope.type) && !client.types.has("*")) {
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  getStatus(): HubStatus {
    return {
      ok: true,
      pid: process.pid,
      hubUrl: this.hubUrl,
      hubHome: this.hubHome,
      followT3: this.followT3,
      t3Server: this.t3Server,
      t3: this.t3.getStatus(),
      sseSubscribers: this.sseClients.size,
      services: this.supervisor.list(),
    };
  }

  async start(): Promise<void> {
    ensureDir(this.hubHome);
    if (fs.existsSync(this.pidFile)) {
      try {
        const prevPid = Number(fs.readFileSync(this.pidFile, "utf8").trim());
        if (prevPid !== process.pid && isPidAlive(prevPid)) {
          appendLog(this.logFile, `Hub already running (pid ${prevPid}); exiting duplicate.`);
          process.exit(0);
        }
      } catch {}
    }
    fs.writeFileSync(this.pidFile, String(process.pid), "utf8");

    this.t3.onEvent((envelope) => {
      this._broadcastEvent(envelope);
    });

    if (this.followT3) {
      const initial = readLiveT3Runtime(this.t3RuntimeFile);
      if (initial.online) {
        this.t3Server = {
          online: true,
          pid: initial.pid,
          origin: initial.origin,
          port: initial.port,
          startedAt: initial.startedAt,
          mode: "follow-t3",
        };
        await this.t3.setMcpUrl(initial.mcpUrl);
        this.t3.startEventStream();
      } else {
        this.supervisor.t3Paused = true;
        this.t3Server = {
          online: false,
          pid: null,
          origin: null,
          port: null,
          reason: initial.reason,
          mode: "follow-t3",
        };
      }
      this._ensureRuntimeDirWatch();
      this.t3.onStreamDisconnect(() => {
        this._schedulePresenceSync(50);
      });
      this.presenceTimer = setInterval(() => {
        this._syncT3Presence().catch(() => {});
      }, this.t3PresenceIntervalMs);
    } else {
      this.t3.startEventStream();
    }

    this.keepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.res.write(`: keepalive ${Date.now()}\n\n`);
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 25_000);

    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || "/", this.hubUrl);
        const p = u.pathname;

        if (req.method === "GET" && p === "/health") {
          return sendJson(res, 200, this.getStatus());
        }

        if (req.method === "POST" && p === "/api/t3/auth/start") {
          const out = await this.t3.startLocalOAuth();
          return sendJson(res, 200, out);
        }

        if (req.method === "POST" && p === "/api/t3/auth/reload") {
          this.t3.reloadAuthFromDisk();
          await this.t3.resetConnection();
          this.t3.stopEventStream();
          this.t3.startEventStream();
          return sendJson(res, 200, { ok: true, t3: this.t3.getStatus() });
        }

        if (req.method === "GET" && p === "/t3/discover") {
          const out = await this.t3.discover();
          return sendJson(res, 200, out);
        }

        if (req.method === "POST" && p === "/t3/call") {
          const body = await readJsonBody(req);
          if (!body?.name || typeof body.name !== "string") {
            return sendJson(res, 400, { ok: false, error: "Missing required `name` field" });
          }
          const result = await this.t3.callMcpTool(body.name, (body.args || {}) as Record<string, unknown>);
          if (result === null) {
            return sendJson(res, 401, {
              ok: false,
              error: this.t3.getStatus().authWarning || "T3 OAuth is not connected",
            });
          }
          return sendJson(res, 200, { ok: true, result });
        }

        if (req.method === "POST" && p === "/t3/send") {
          const body = await readJsonBody(req);
          if (!body?.threadId || !body?.message) {
            return sendJson(res, 400, { ok: false, error: "Requires `threadId` and `message`" });
          }
          const out = await this.t3.sendToThread({
            threadId: String(body.threadId),
            message: String(body.message),
            mode: (body.mode || "auto") as "auto" | "queue" | "restart",
            clientRequestId: typeof body.clientRequestId === "string" ? body.clientRequestId : undefined,
          });
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "GET" && p === "/events") {
          const typeParam = u.searchParams.get("type");
          const types = typeParam
            ? new Set(
                typeParam
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              )
            : null;
          const replay = Math.max(0, Math.min(Number(u.searchParams.get("replay") || 0), MAX_RECENT_EVENTS));

          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
          });
          res.write(`: connected\n\n`);

          if (replay > 0) {
            const slice = this.recentEvents.slice(-replay);
            for (const ev of slice) {
              if (!types || types.has(ev.type) || types.has("*")) {
                res.write(`event: hub\ndata: ${JSON.stringify(ev)}\n\n`);
              }
            }
          }

          const client: SseClient = { res, types };
          this.sseClients.add(client);
          req.on("close", () => {
            this.sseClients.delete(client);
          });
          return;
        }

        if (req.method === "POST" && p === "/events/emit") {
          const body = await readJsonBody(req);
          if (!body?.type || typeof body.type !== "string") {
            return sendJson(res, 400, { ok: false, error: "Requires `type` string" });
          }
          const envelope: HubEventEnvelope = {
            source: "custom",
            type: body.type,
            eventId: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            cursor: null,
            receivedAt: new Date().toISOString(),
            data: (body.data ?? {}) as Record<string, unknown>,
          };
          this._broadcastEvent(envelope);
          return sendJson(res, 200, { ok: true, event: envelope });
        }

        if (req.method === "GET" && p === "/services") {
          return sendJson(res, 200, { ok: true, services: this.supervisor.list() });
        }

        if (req.method === "POST" && p === "/services/register") {
          const body = (await readJsonBody(req)) as RegisterServiceInput;
          if (body?.id && !body?.force) {
            const existing = this.supervisor.get(body.id);
            if (
              existing &&
              existing.status === "running" &&
              path.resolve(existing.script) === path.resolve(body.cwd || process.cwd(), body.script)
            ) {
              return sendJson(res, 200, { ok: true, service: existing, unchanged: true });
            }
          }
          const service = await this.supervisor.register(body);
          return sendJson(res, 200, { ok: true, service });
        }

        const svcMatch = p.match(/^\/services\/([^/]+)(?:\/(start|stop|restart|logs))?$/);
        if (svcMatch) {
          const id = decodeURIComponent(svcMatch[1]);
          const action = svcMatch[2];
          if (req.method === "DELETE" && !action) {
            const out = await this.supervisor.remove(id);
            return sendJson(res, 200, { ok: true, ...out });
          }
          if (req.method === "POST" && action === "start") {
            return sendJson(res, 200, { ok: true, service: await this.supervisor.start(id) });
          }
          if (req.method === "POST" && action === "stop") {
            return sendJson(res, 200, { ok: true, service: await this.supervisor.stop(id, { disable: true }) });
          }
          if (req.method === "POST" && action === "restart") {
            return sendJson(res, 200, { ok: true, service: await this.supervisor.restart(id) });
          }
          if (req.method === "GET" && action === "logs") {
            const lines = Number(u.searchParams.get("lines") || 50);
            return sendJson(res, 200, { ok: true, id, logs: this.supervisor.readLogs(id, lines) });
          }
        }

        if (req.method === "POST" && p === "/shutdown") {
          sendJson(res, 200, { ok: true, shuttingDown: true });
          setTimeout(() => {
            this.stop().finally(() => process.exit(0));
          }, 50);
          return;
        }

        sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${p}` });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error)?.message || String(err) });
      }
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, resolve);
    });

    await this.supervisor.startAll();
    const msg = `t3-hub daemon listening on ${this.hubUrl} (home: ${this.hubHome}, T3: ${this.t3.getStatus().mode})`;
    appendLog(this.logFile, msg);
    console.error(`[t3-hub] ${msg}`);
  }

  async stop(): Promise<void> {
    if (this.runtimeWatcher) {
      try {
        this.runtimeWatcher.close();
      } catch {}
      this.runtimeWatcher = null;
    }
    if (this.presenceDebounceTimer) {
      clearTimeout(this.presenceDebounceTimer);
      this.presenceDebounceTimer = null;
    }
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const client of this.sseClients) {
      try {
        client.res.end();
      } catch {}
    }
    this.sseClients.clear();
    await this.supervisor.stopAll();
    this.t3.stopEventStream();
    await this.t3.resetConnection();
    if (this.server) {
      const srv = this.server;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      this.server = null;
    }
    try {
      if (fs.existsSync(this.pidFile) && Number(fs.readFileSync(this.pidFile, "utf8").trim()) === process.pid) {
        fs.unlinkSync(this.pidFile);
      }
    } catch {}
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const cliOpts = parseArgs(process.argv.slice(2));
  const daemon = new T3HubDaemon(cliOpts);
  process.on("uncaughtException", (err) => {
    appendLog(daemon.logFile, `Uncaught exception: ${err?.stack || err}`);
  });
  process.on("unhandledRejection", (err) => {
    appendLog(daemon.logFile, `Unhandled rejection: ${(err as Error)?.stack || err}`);
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      daemon.stop().finally(() => process.exit(0));
    });
  }
  daemon.start().catch((err) => {
    appendLog(daemon.logFile, `Fatal startup error: ${(err as Error)?.stack || err}`);
    console.error("[t3-hub] Fatal startup error:", err);
    process.exit(1);
  });
}
