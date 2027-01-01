import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ensureDir, readJsonFile, resolveStableExecPath, writeJsonFile } from "./config.ts";

const execFileAsync = promisify(execFile);

const MAX_LOG_BYTES = 1024 * 1024;
const CRASH_WINDOW_MS = 30_000;
const MAX_CRASHES_IN_WINDOW = 5;

export type ServiceStatus = "running" | "stopped" | "standby" | "restarting" | "crashed";

export interface ServiceConfig {
  id: string;
  script: string;
  cwd: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceInfo extends ServiceConfig {
  status: ServiceStatus;
  pid: number | null;
  startedAt: string | null;
  restarts: number;
  lastExitCode: number | null;
  lastSignal: NodeJS.Signals | null;
  logFile: string;
}

export interface RegisterServiceInput {
  id?: string;
  script: string;
  cwd?: string;
  cmd?: string;
  args?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
  force?: boolean;
}

interface ServiceRuntime {
  child: ChildProcess | null;
  pid: number | null;
  status: ServiceStatus;
  startedAt: string | null;
  lastExitCode: number | null;
  lastSignal: NodeJS.Signals | null;
  restarts: number;
  crashTimestamps: number[];
  restartTimer: ReturnType<typeof setTimeout> | null;
  manualStop: boolean;
}

function slugifyId(raw: string): string {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `svc-${Date.now()}`;
}

export function inferServiceId(scriptPath: string): string {
  const abs = path.resolve(scriptPath);
  const base = path.basename(abs, path.extname(abs));
  if (/^(index|main|watch|watcher|daemon|server)$/i.test(base)) {
    const parent = path.basename(path.dirname(abs));
    if (parent) return slugifyId(parent);
  }
  return slugifyId(base);
}

export function inferCommandForScript(scriptPath: string, explicitCmd?: string): string {
  if (explicitCmd) return explicitCmd;
  const ext = path.extname(scriptPath).toLowerCase();
  if (ext === ".py") return process.platform === "win32" ? "python" : "python3";
  if (ext === ".sh") return "sh";
  if (ext === ".ps1") return "powershell.exe";
  return resolveStableExecPath();
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child?.pid;
  if (!pid) return;

  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {}
    try {
      child.kill("SIGKILL");
    } catch {}
    return;
  }

  const signalGroup = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      try {
        process.kill(pid, sig);
        return true;
      } catch {
        return false;
      }
    }
  };

  if (!signalGroup("SIGTERM")) return;

  const exited = await new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

  if (!exited) {
    signalGroup("SIGKILL");
  }
}

export class ServiceSupervisor {
  hubHome: string;
  hubUrl: string;
  servicesFile: string;
  logsDir: string;
  configs = new Map<string, ServiceConfig>();
  runtimes = new Map<string, ServiceRuntime>();
  stopping = false;
  t3Paused = false;

  constructor({ hubHome, hubUrl }: { hubHome: string; hubUrl: string }) {
    this.hubHome = hubHome;
    this.hubUrl = hubUrl;
    this.servicesFile = path.join(hubHome, "services.json");
    this.logsDir = path.join(hubHome, "logs");
    ensureDir(this.logsDir);

    const saved = readJsonFile<ServiceConfig[]>(this.servicesFile, []);
    for (const item of Array.isArray(saved) ? saved : []) {
      if (item?.id && item?.script) {
        this.configs.set(item.id, item);
      }
    }
  }

  private _persist(): void {
    writeJsonFile(this.servicesFile, Array.from(this.configs.values()));
  }

  private _logPath(id: string): string {
    return path.join(this.logsDir, `${id}.log`);
  }

  private _appendServiceLog(id: string, text: string): void {
    const file = this._logPath(id);
    try {
      ensureDir(this.logsDir);
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
        const tail = fs.readFileSync(file, "utf8").slice(-Math.floor(MAX_LOG_BYTES / 2));
        fs.writeFileSync(file, tail, "utf8");
      }
      fs.appendFileSync(file, text, "utf8");
    } catch {}
  }

  private _ensureRuntime(id: string): ServiceRuntime {
    let rt = this.runtimes.get(id);
    if (!rt) {
      rt = {
        child: null,
        pid: null,
        status: "stopped",
        startedAt: null,
        lastExitCode: null,
        lastSignal: null,
        restarts: 0,
        crashTimestamps: [],
        restartTimer: null,
        manualStop: false,
      };
      this.runtimes.set(id, rt);
    }
    return rt;
  }

  list(): ServiceInfo[] {
    return Array.from(this.configs.values()).map((cfg) => {
      const rt = this.runtimes.get(cfg.id);
      const status: ServiceStatus =
        this.t3Paused && cfg.enabled && (!rt || rt.status === "stopped" || rt.status === "standby")
          ? "standby"
          : rt?.status || "stopped";
      return {
        ...cfg,
        status,
        pid: rt?.pid || null,
        startedAt: rt?.startedAt || null,
        restarts: rt?.restarts || 0,
        lastExitCode: rt?.lastExitCode ?? null,
        lastSignal: rt?.lastSignal ?? null,
        logFile: this._logPath(cfg.id),
      };
    });
  }

  get(id: string): ServiceInfo | null {
    return this.list().find((s) => s.id === id) || null;
  }

  async register({
    id,
    script,
    cwd,
    cmd,
    args = [],
    env = {},
    enabled = true,
  }: RegisterServiceInput): Promise<ServiceInfo> {
    if (!script || typeof script !== "string") {
      throw new Error("register requires `script` path");
    }
    const absScript = path.resolve(cwd || process.cwd(), script);
    if (!fs.existsSync(absScript)) {
      throw new Error(`Script does not exist: ${absScript}`);
    }
    const absCwd = path.resolve(cwd || path.dirname(absScript));
    const serviceId = id ? slugifyId(id) : inferServiceId(absScript);
    const resolvedCmd = inferCommandForScript(absScript, cmd);

    const existing = this.configs.get(serviceId);
    const now = new Date().toISOString();
    const record: ServiceConfig = {
      id: serviceId,
      script: absScript,
      cwd: absCwd,
      cmd: resolvedCmd,
      args: Array.isArray(args) ? args.map(String) : [],
      env: env && typeof env === "object" ? env : {},
      enabled: Boolean(enabled),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    this.configs.set(serviceId, record);
    this._persist();

    if (record.enabled) {
      if (this.t3Paused) {
        const rt = this._ensureRuntime(serviceId);
        rt.status = "standby";
      } else {
        await this.restart(serviceId);
      }
    } else {
      await this.stop(serviceId);
    }
    return this.get(serviceId)!;
  }

  async start(id: string): Promise<ServiceInfo> {
    const cfg = this.configs.get(id);
    if (!cfg) throw new Error(`Unknown service: ${id}`);

    const rt = this._ensureRuntime(id);
    if (rt.restartTimer) {
      clearTimeout(rt.restartTimer);
      rt.restartTimer = null;
    }
    if (rt.child && rt.status === "running") {
      return this.get(id)!;
    }

    if (this.t3Paused) {
      rt.manualStop = false;
      cfg.enabled = true;
      this._persist();
      rt.status = "standby";
      return this.get(id)!;
    }

    rt.manualStop = false;
    cfg.enabled = true;
    this._persist();

    const spawnArgs =
      path.extname(cfg.script).toLowerCase() === ".ps1"
        ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cfg.script, ...cfg.args]
        : [cfg.script, ...cfg.args];

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...cfg.env,
      T3_HUB_MANAGED: "1",
      T3_HUB_URL: this.hubUrl,
      T3_HUB_PORT: String(new URL(this.hubUrl).port || 4101),
      T3_HUB_HOME: this.hubHome,
      T3_HUB_SERVICE_ID: id,
    };
    delete childEnv.T3CODE_THREAD_ID;
    delete childEnv.T3CODE_MCP_SERVER;
    delete childEnv.T3CODE_AGENT_SCOPE_UNIT;

    this._appendServiceLog(
      id,
      `\n[${new Date().toISOString()}] [t3-hub] starting: ${cfg.cmd} ${spawnArgs.join(" ")}\n`,
    );

    const child = spawn(cfg.cmd, spawnArgs, {
      cwd: cfg.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    rt.child = child;
    rt.pid = child.pid || null;
    rt.status = "running";
    rt.startedAt = new Date().toISOString();

    child.stdout?.on("data", (chunk: Buffer) => this._appendServiceLog(id, chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => this._appendServiceLog(id, chunk.toString("utf8")));

    child.on("error", (err) => {
      this._appendServiceLog(id, `[${new Date().toISOString()}] [t3-hub] spawn error: ${err.message}\n`);
    });

    child.on("exit", (code, signal) => {
      if (rt.child !== child) return;
      rt.child = null;
      rt.pid = null;
      rt.lastExitCode = code;
      rt.lastSignal = signal;
      this._appendServiceLog(
        id,
        `[${new Date().toISOString()}] [t3-hub] exited (code=${code}, signal=${signal})\n`,
      );

      if (this.stopping || this.t3Paused || rt.manualStop || !this.configs.get(id)?.enabled) {
        rt.status = this.t3Paused && this.configs.get(id)?.enabled ? "standby" : "stopped";
        return;
      }

      const now = Date.now();
      rt.crashTimestamps = rt.crashTimestamps.filter((ts) => now - ts < CRASH_WINDOW_MS);
      rt.crashTimestamps.push(now);

      if (rt.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
        rt.status = "crashed";
        this._appendServiceLog(
          id,
          `[${new Date().toISOString()}] [t3-hub] crash loop detected (${MAX_CRASHES_IN_WINDOW} exits in 30s); paused until manual restart.\n`,
        );
        return;
      }

      const delayMs = Math.min(1000 * 2 ** (rt.crashTimestamps.length - 1), 15_000);
      rt.status = "restarting";
      rt.restarts += 1;
      rt.restartTimer = setTimeout(() => {
        rt.restartTimer = null;
        if (!this.stopping && !rt.manualStop && this.configs.get(id)?.enabled) {
          this.start(id).catch(() => {});
        }
      }, delayMs);
    });

    return this.get(id)!;
  }

  async stop(id: string, { disable = false }: { disable?: boolean } = {}): Promise<ServiceInfo> {
    const cfg = this.configs.get(id);
    if (!cfg) throw new Error(`Unknown service: ${id}`);

    const rt = this._ensureRuntime(id);
    rt.manualStop = true;
    if (rt.restartTimer) {
      clearTimeout(rt.restartTimer);
      rt.restartTimer = null;
    }
    if (disable) {
      cfg.enabled = false;
      this._persist();
    }
    if (rt.child) {
      const child = rt.child;
      await killProcessTree(child);
      rt.child = null;
      rt.pid = null;
    }
    rt.status = "stopped";
    return this.get(id)!;
  }

  async restart(id: string): Promise<ServiceInfo> {
    const cfg = this.configs.get(id);
    if (!cfg) throw new Error(`Unknown service: ${id}`);
    const rt = this._ensureRuntime(id);
    rt.crashTimestamps = [];
    await this.stop(id, { disable: false });
    return this.start(id);
  }

  async remove(id: string): Promise<{ removed: true; id: string }> {
    if (!this.configs.has(id)) throw new Error(`Unknown service: ${id}`);
    await this.stop(id, { disable: true });
    this.configs.delete(id);
    this.runtimes.delete(id);
    this._persist();
    return { removed: true, id };
  }

  readLogs(id: string, lines = 50): string {
    const file = this._logPath(id);
    if (!fs.existsSync(file)) return "";
    const text = fs.readFileSync(file, "utf8");
    const split = text.split(/\r?\n/);
    const n = Math.max(1, Math.min(Number(lines) || 50, 1000));
    return split.slice(-n).join("\n");
  }

  async pauseAllForT3Offline(): Promise<void> {
    if (this.t3Paused) return;
    this.t3Paused = true;
    const ids = Array.from(this.configs.keys());
    await Promise.all(
      ids.map(async (id) => {
        const cfg = this.configs.get(id);
        const rt = this._ensureRuntime(id);
        if (rt.restartTimer) {
          clearTimeout(rt.restartTimer);
          rt.restartTimer = null;
        }
        if (rt.child) {
          const child = rt.child;
          this._appendServiceLog(
            id,
            `[${new Date().toISOString()}] [t3-hub] T3 Code offline; pausing watcher.\n`,
          );
          await killProcessTree(child);
          rt.child = null;
          rt.pid = null;
        }
        if (cfg?.enabled) {
          rt.status = "standby";
        }
      }),
    );
  }

  async resumeAllForT3Online(): Promise<void> {
    const wasPaused = this.t3Paused;
    this.t3Paused = false;
    if (!wasPaused) return;
    for (const cfg of this.configs.values()) {
      if (!cfg.enabled) continue;
      const rt = this._ensureRuntime(cfg.id);
      rt.crashTimestamps = [];
      try {
        await this.start(cfg.id);
      } catch (err) {
        this._appendServiceLog(
          cfg.id,
          `[t3-hub] failed to resume on T3 online: ${(err as Error)?.message || err}\n`,
        );
      }
    }
  }

  async startAll(): Promise<void> {
    if (this.t3Paused) {
      for (const cfg of this.configs.values()) {
        if (cfg.enabled) {
          const rt = this._ensureRuntime(cfg.id);
          rt.status = "standby";
        }
      }
      return;
    }
    for (const cfg of this.configs.values()) {
      if (cfg.enabled) {
        try {
          await this.start(cfg.id);
        } catch (err) {
          this._appendServiceLog(
            cfg.id,
            `[t3-hub] failed to start on boot: ${(err as Error)?.message || err}\n`,
          );
        }
      }
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    const ids = Array.from(this.configs.keys());
    await Promise.all(
      ids.map(async (id) => {
        const rt = this.runtimes.get(id);
        if (!rt) return;
        if (rt.restartTimer) clearTimeout(rt.restartTimer);
        if (rt.child) await killProcessTree(rt.child);
      }),
    );
  }
}
