import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const T3_UPSTREAM_REPO = "https://github.com/pingdotgg/t3code";

export function assertLoopbackUrl(rawUrl, label = "URL") {
  let parsed;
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

export function getHubHome(overrideHome) {
  return path.resolve(
    overrideHome || process.env.T3_HUB_HOME || path.join(os.homedir(), ".t3-hub"),
  );
}

export function getHubPort(overridePort) {
  const raw = overridePort ?? process.env.T3_HUB_PORT ?? 4101;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid T3_HUB_PORT: ${raw}`);
  }
  return port;
}

export function getHubUrl(overridePort) {
  if (overridePort !== undefined && overridePort !== null) {
    return `http://127.0.0.1:${getHubPort(overridePort)}`;
  }
  if (process.env.T3_HUB_URL) {
    return assertLoopbackUrl(process.env.T3_HUB_URL, "T3_HUB_URL");
  }
  return `http://127.0.0.1:${getHubPort()}`;
}

export function getT3RuntimeFilePath(overrideFile) {
  if (overrideFile) return path.resolve(overrideFile);
  const t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  return path.join(t3Home, "userdata", "server-runtime.json");
}

/**
 * Reads T3 Code's `server-runtime.json` and verifies its `pid` is actually alive.
 */
export function readLiveT3Runtime(overrideFile) {
  const runtimeFile = getT3RuntimeFilePath(overrideFile);
  if (!fs.existsSync(runtimeFile)) {
    return { online: false, runtimeFile, reason: "runtime_file_missing" };
  }
  try {
    const info = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
    const pid = Number(info?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
      return { online: false, runtimeFile, pid: Number.isInteger(pid) ? pid : null, reason: "pid_not_alive" };
    }
    let origin = null;
    if (typeof info?.origin === "string" && info.origin.trim()) {
      origin = assertLoopbackUrl(info.origin.trim(), "T3 runtime origin");
    } else if (Number.isInteger(info?.port) && info.port > 0) {
      origin = `http://127.0.0.1:${info.port}`;
    }
    if (!origin) {
      return { online: false, runtimeFile, pid, reason: "missing_origin" };
    }
    const port = Number(new URL(origin).port || info?.port || 3773);
    return {
      online: true,
      runtimeFile,
      pid,
      origin,
      port,
      mcpUrl: `${origin}/mcp`,
      startedAt: info?.startedAt || null,
    };
  } catch {
    return { online: false, runtimeFile, reason: "parse_error" };
  }
}

export function detectT3McpUrl() {
  if (process.env.T3_MCP_URL) return assertLoopbackUrl(process.env.T3_MCP_URL, "T3_MCP_URL");
  if (process.env.T3_ACP_MCP_ENDPOINT) {
    return assertLoopbackUrl(process.env.T3_ACP_MCP_ENDPOINT, "T3_ACP_MCP_ENDPOINT");
  }
  const live = readLiveT3Runtime();
  if (live.online && live.mcpUrl) return live.mcpUrl;
  const runtimeFile = getT3RuntimeFilePath();
  try {
    if (fs.existsSync(runtimeFile)) {
      const info = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
      if (typeof info?.origin === "string" && info.origin.trim()) {
        return assertLoopbackUrl(`${info.origin.replace(/\/+$/, "")}/mcp`, "T3_MCP_URL");
      }
      if (Number.isInteger(info?.port) && info.port > 0) {
        return `http://127.0.0.1:${info.port}/mcp`;
      }
    }
  } catch {}
  return "http://127.0.0.1:3773/mcp";
}

function findOnPath(names) {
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

export function resolveT3CliPath() {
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

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(filePath, data, { secret = false } = {}) {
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

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function appendLog(logFile, line) {
  try {
    ensureDir(path.dirname(logFile));
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {}
}
