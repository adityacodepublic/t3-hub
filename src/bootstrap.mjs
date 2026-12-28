import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getHubHome, getHubPort, getHubUrl } from "./config.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.join(__dirname, "daemon.mjs");

const startingPromises = new Map();

/**
 * Strips T3 Code session-scoped env vars so OS reapers (especially macOS
 * `reapMacJobs`, which tracks `T3CODE_AGENT_SCOPE_UNIT`) never kill the daemon.
 */
export function buildCleanDaemonEnv(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.T3CODE_AGENT_SCOPE_UNIT;
  delete env.T3CODE_THREAD_ID;
  delete env.T3CODE_MCP_SERVER;
  delete env.T3_ACP_MCP_AUTHORIZATION;
  delete env.T3_ACP_MCP_ENDPOINT;
  delete env.T3_HUB_MANAGED;
  delete env.T3_HUB_SERVICE_ID;
  return env;
}

export async function isHubHealthy(hubUrl = getHubUrl(), timeoutMs = 1000) {
  try {
    const res = await fetch(`${hubUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (!/[\s"]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function buildWindowsTaskXml({ command, args, description }) {
  return `\uFEFF<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${escapeXml(description)}</Description>
  </RegistrationInfo>
  <Triggers />
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(command)}</Command>
      <Arguments>${escapeXml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

async function launchWindows({ port, hubHome, daemonArgs }) {
  const conhost = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe");
  const hasConhost = fs.existsSync(conhost);
  const taskName = port === 4101 ? "T3HubDaemon" : `T3HubDaemon_${port}`;

  // Modern, zero-VBScript, zero-console-popup Windows escape out of T3's Kill Job Object:
  // Windows Task Scheduler runs `conhost.exe --headless node.exe daemon.mjs ...`
  const command = hasConhost ? conhost : process.execPath;
  const argList = hasConhost
    ? ["--headless", process.execPath, DAEMON_PATH, ...daemonArgs]
    : [DAEMON_PATH, ...daemonArgs];
  const argsString = argList.map(quoteWinArg).join(" ");

  try {
    // If `t3-hub service install` already registered the logon boot task, run it without overwriting its triggers.
    let preserveInstalled = false;
    try {
      const { stdout } = await execFileAsync("schtasks.exe", ["/Query", "/TN", taskName, "/XML"], {
        windowsHide: true,
        timeout: 4000,
      });
      if (/<LogonTrigger\b/i.test(stdout) && /conhost\.exe/i.test(stdout)) {
        preserveInstalled = true;
      }
    } catch {}

    if (!preserveInstalled) {
      const tmpXml = path.join(os.tmpdir(), `t3-hub-task-${process.pid}-${Date.now()}.xml`);
      const xml = buildWindowsTaskXml({
        command,
        args: argsString,
        description: `T3 Hub local daemon on port ${port} (${hubHome})`,
      });
      fs.writeFileSync(tmpXml, xml, "utf16le");
      try {
        await execFileAsync("schtasks.exe", ["/Create", "/TN", taskName, "/XML", tmpXml, "/F"], {
          windowsHide: true,
          timeout: 6000,
        });
      } finally {
        try {
          fs.unlinkSync(tmpXml);
        } catch {}
      }
    }
    await execFileAsync("schtasks.exe", ["/Run", "/TN", taskName], {
      windowsHide: true,
      timeout: 5000,
    });
    return;
  } catch {
    // Fallback if Task Scheduler is restricted on the host: still use conhost --headless + detached.
    const child = spawn(command, argList, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: buildCleanDaemonEnv({ T3_HUB_HOME: hubHome, T3_HUB_PORT: String(port) }),
    });
    child.unref();
  }
}

async function launchLinux({ port, hubHome, daemonArgs }) {
  const unitName = port === 4101 ? "t3-hub.service" : `t3-hub-${port}.service`;
  const env = buildCleanDaemonEnv({ T3_HUB_HOME: hubHome, T3_HUB_PORT: String(port) });

  // Move outside T3 Code's `app-t3code-agents-*.slice` via a transient systemd user service.
  if (env.XDG_RUNTIME_DIR) {
    try {
      await execFileAsync(
        "systemd-run",
        [
          "--user",
          `--unit=${unitName}`,
          "--slice=app.slice",
          "--collect",
          "--quiet",
          "--no-block",
          `--setenv=T3_HUB_HOME=${hubHome}`,
          `--setenv=T3_HUB_PORT=${port}`,
          "--",
          process.execPath,
          DAEMON_PATH,
          ...daemonArgs,
        ],
        { env, timeout: 5000 },
      );
      return;
    } catch {}
  }

  // Fallback (containers / WSL / non-systemd Linux).
  const child = spawn(process.execPath, [DAEMON_PATH, ...daemonArgs], {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
}

function launchDarwin({ port, hubHome, daemonArgs }) {
  // Stripping T3CODE_AGENT_SCOPE_UNIT prevents T3 Code's macOS reapMacJobs from killing it.
  const child = spawn(process.execPath, [DAEMON_PATH, ...daemonArgs], {
    detached: true,
    stdio: "ignore",
    env: buildCleanDaemonEnv({ T3_HUB_HOME: hubHome, T3_HUB_PORT: String(port) }),
  });
  child.unref();
}

export async function launchDaemonDetached({ port = getHubPort(), hubHome = getHubHome() } = {}) {
  const daemonArgs = ["--home", hubHome, "--port", String(port)];
  if (process.env.T3_MCP_URL) {
    daemonArgs.push("--t3-mcp-url", process.env.T3_MCP_URL);
  }
  if (process.platform === "win32") {
    await launchWindows({ port, hubHome, daemonArgs });
    return;
  }
  if (process.platform === "linux") {
    await launchLinux({ port, hubHome, daemonArgs });
    return;
  }
  launchDarwin({ port, hubHome, daemonArgs });
}

export async function ensureHubRunning({
  port = getHubPort(),
  hubHome = getHubHome(),
  hubUrl = getHubUrl(port),
  timeoutMs = 15_000,
} = {}) {
  if (await isHubHealthy(hubUrl)) return true;

  if (!startingPromises.has(hubUrl)) {
    const p = (async () => {
      await launchDaemonDetached({ port, hubHome });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await isHubHealthy(hubUrl, 800)) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    })().finally(() => {
      startingPromises.delete(hubUrl);
    });
    startingPromises.set(hubUrl, p);
  }
  return startingPromises.get(hubUrl);
}
