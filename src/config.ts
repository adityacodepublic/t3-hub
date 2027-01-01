import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const T3_UPSTREAM_REPO = "https://github.com/pingdotgg/t3code";

export interface LiveT3RuntimeOnline {
  online: true;
  runtimeFile: string;
  pid: number;
  origin: string;
  port: number;
  mcpUrl: string;
  startedAt: string | null;
}

export interface LiveT3RuntimeOffline {
  online: false;
  runtimeFile: string;
  pid?: number | null;
  reason: "runtime_file_missing" | "pid_not_alive" | "missing_origin" | "parse_error";
}

export type LiveT3Runtime = LiveT3RuntimeOnline | LiveT3RuntimeOffline;

export function assertLoopbackUrl(rawUrl: string, label = "URL"): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL: ${rawUrl}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-local ${label} (${rawUrl}). Only loopback addresses (127.0.0.1 / localhost / ::1) are allowed.`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function getHubHome(overrideHome?: string): string {
  return path.resolve(
    overrideHome || process.env.T3_HUB_HOME || path.join(os.homedir(), ".t3-hub"),
  );
}

export function getHubPort(overridePort?: number | string): number {
  const raw = overridePort ?? process.env.T3_HUB_PORT ?? 4101;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid T3_HUB_PORT: ${raw}`);
  }
  return port;
}

export function getHubUrl(overridePort?: number | string | null): string {
  if (overridePort !== undefined && overridePort !== null) {
    return `http://127.0.0.1:${getHubPort(overridePort)}`;
  }
  if (process.env.T3_HUB_URL) {
    return assertLoopbackUrl(process.env.T3_HUB_URL, "T3_HUB_URL");
  }
  return `http://127.0.0.1:${getHubPort()}`;
}

export function getT3RuntimeFilePath(overrideFile?: string): string {
  if (overrideFile) return path.resolve(overrideFile);
  const t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  return path.join(t3Home, "userdata", "server-runtime.json");
}

/**
 * Reads T3 Code's `server-runtime.json` and verifies its `pid` is actually alive.
 */
export function readLiveT3Runtime(overrideFile?: string): LiveT3Runtime {
  const runtimeFile = getT3RuntimeFilePath(overrideFile);
  if (!fs.existsSync(runtimeFile)) {
    return { online: false, runtimeFile, reason: "runtime_file_missing" };
  }
  try {
    const info = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as Record<string, unknown>;
    const pid = Number(info?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
      return {
        online: false,
        runtimeFile,
        pid: Number.isInteger(pid) ? pid : null,
        reason: "pid_not_alive",
      };
    }
    let origin: string | null = null;
    if (typeof info?.origin === "string" && info.origin.trim()) {
      origin = assertLoopbackUrl(info.origin.trim(), "T3 runtime origin");
    } else if (typeof info?.port === "number" && Number.isInteger(info.port) && info.port > 0) {
      origin = `http://127.0.0.1:${info.port}`;
    }
    if (!origin) {
      return { online: false, runtimeFile, pid, reason: "missing_origin" };
    }
    const port = Number(new URL(origin).port || (typeof info?.port === "number" ? info.port : 3773));
    return {
      online: true,
      runtimeFile,
      pid,
      origin,
      port,
      mcpUrl: `${origin}/mcp`,
      startedAt: typeof info?.startedAt === "string" ? info.startedAt : null,
    };
  } catch {
    return { online: false, runtimeFile, reason: "parse_error" };
  }
}

export function detectT3McpUrl(): string {
  if (process.env.T3_MCP_URL) return assertLoopbackUrl(process.env.T3_MCP_URL, "T3_MCP_URL");
  if (process.env.T3_ACP_MCP_ENDPOINT) {
    return assertLoopbackUrl(process.env.T3_ACP_MCP_ENDPOINT, "T3_ACP_MCP_ENDPOINT");
  }
  const live = readLiveT3Runtime();
  if (live.online && live.mcpUrl) return live.mcpUrl;
  const runtimeFile = getT3RuntimeFilePath();
  try {
    if (fs.existsSync(runtimeFile)) {
      const info = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as Record<string, unknown>;
      if (typeof info?.origin === "string" && info.origin.trim()) {
        return assertLoopbackUrl(`${info.origin.replace(/\/+$/, "")}/mcp`, "T3_MCP_URL");
      }
      if (typeof info?.port === "number" && Number.isInteger(info.port) && info.port > 0) {
        return `http://127.0.0.1:${info.port}/mcp`;
      }
    }
  } catch {}
  return "http://127.0.0.1:3773/mcp";
}

function findOnPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }
  return null;
}

export function resolveT3CliPath(): string {
  const explicit = process.env.T3_CLI_PATH || process.env.T3CODE_CLI_PATH;
  if (explicit) return explicit;

  const isWin = process.platform === "win32";
  const onPath = findOnPath(isWin ? ["t3.cmd", "t3.exe", "t3"] : ["t3"]);
  if (onPath) return onPath;

  const t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  const fallback = isWin
    ? path.join(t3Home, "bin", "t3.cmd")
    : path.join(t3Home, "bin", "t3");
  if (fs.existsSync(fallback)) return fallback;

  return isWin ? "t3.cmd" : "t3";
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonFile(
  filePath: string,
  data: unknown,
  { secret = false }: { secret?: boolean } = {},
): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, content, {
    encoding: "utf8",
    ...(secret && process.platform !== "win32" ? { mode: 0o600 } : {}),
  });
  fs.renameSync(tmp, filePath);
  if (secret && process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
  }
}

export function resolveStableExecPath(execPath = process.execPath): string {
  try {
    return fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function appendLog(logFile: string, line: string): void {
  try {
    ensureDir(path.dirname(logFile));
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {}
}
