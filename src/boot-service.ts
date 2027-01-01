import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ensureHubRunning, isHubHealthy } from "./bootstrap.ts";
import { ensureDir, getHubHome, getHubPort, getHubUrl, resolveStableExecPath } from "./config.ts";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.join(__dirname, "daemon.js");

export const SERVICE_NAME = "t3-hub";
export const SYSTEMD_UNIT_FILE = `${SERVICE_NAME}.service`;
export const LAUNCHD_LABEL = "com.gitcodepublic.t3-hub.service";
export const LAUNCHD_PLIST_FILE = `${LAUNCHD_LABEL}.plist`;
export const WINDOWS_TASK_FILE = `${SERVICE_NAME}-task.xml`;

export interface BootServiceStatus {
  kind: "schtasks" | "launchd" | "systemd" | "unsupported";
  taskName?: string;
  label?: string;
  unit?: string;
  unitPath: string | null;
  installed: boolean;
  enabled: boolean;
  logonTrigger: boolean;
  running: boolean;
}

export interface BootServiceOptions {
  platform?: NodeJS.Platform;
  hubHome?: string;
  port?: number;
  hubUrl?: string;
}

function escapeXmlText(value: string): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function quoteWindowsArgument(value: string): string {
  return `"${String(value).replace(/(\\+)$/, "$1$1")}"`;
}

function escapeSystemdSpecifiers(value: string): string {
  return String(value).replaceAll("%", "%%");
}

function quoteSystemdValue(value: string): string {
  const escaped = escapeSystemdSpecifiers(value);
  return /[\s"'\\]/.test(escaped)
    ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : escaped;
}

export function serviceTaskIsDisabled(taskXml: string): boolean {
  return /<Settings>[\s\S]*?<\/Settings>/.exec(taskXml)?.[0].includes("<Enabled>false</Enabled>") === true;
}

export function disabledServiceTask(taskXml: string): string {
  return serviceTaskIsDisabled(taskXml)
    ? taskXml
    : taskXml.replace("  </Settings>", "    <Enabled>false</Enabled>\n  </Settings>");
}

export function getWindowsTaskName(port = getHubPort()): string {
  return port === 4101 ? "T3HubDaemon" : `T3HubDaemon_${port}`;
}

export function resolveWindowsUserId(): string {
  const user = process.env.USERNAME || os.userInfo().username;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${user}` : user;
}

export function renderWindowsBootTask({
  program,
  hubHome,
  port,
  userId = resolveWindowsUserId(),
  conhostPath = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe"),
}: {
  program: readonly string[];
  hubHome: string;
  port: number;
  userId?: string;
  conhostPath?: string;
}): string {
  const args = [...program, "--home", hubHome, "--port", String(port)]
    .map(quoteWindowsArgument)
    .join(" ");
  return [
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo>`,
    `    <Description>T3 Hub local daemon</Description>`,
    `  </RegistrationInfo>`,
    `  <Triggers>`,
    `    <LogonTrigger>`,
    `      <UserId>${escapeXmlText(userId)}</UserId>`,
    `    </LogonTrigger>`,
    `    <TimeTrigger>`,
    `      <StartBoundary>2000-01-01T00:00:00</StartBoundary>`,
    `      <Repetition>`,
    `        <Interval>PT1M</Interval>`,
    `      </Repetition>`,
    `    </TimeTrigger>`,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <UserId>${escapeXmlText(userId)}</UserId>`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Priority>5</Priority>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>${escapeXmlText(conhostPath)}</Command>`,
    `      <Arguments>--headless ${escapeXmlText(args)}</Arguments>`,
    `      <WorkingDirectory>${escapeXmlText(hubHome)}</WorkingDirectory>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    ``,
  ].join("\n");
}

export function renderLaunchdPlist({
  program,
  hubHome,
  port,
  homeDir = os.homedir(),
  environmentPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin",
  logPath = path.join(hubHome, "boot-service.log"),
  label = LAUNCHD_LABEL,
}: {
  program: readonly string[];
  hubHome: string;
  port: number;
  homeDir?: string;
  environmentPath?: string;
  logPath?: string;
  label?: string;
}): string {
  const fullProgram = [...program, "--home", hubHome, "--port", String(port)];
  const envEntries: Record<string, string> = {
    PATH: environmentPath,
    T3_HUB_HOME: hubHome,
    T3_HUB_PORT: String(port),
  };
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXmlText(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...fullProgram.map((arg) => `    <string>${escapeXmlText(arg)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(envEntries).flatMap(([k, v]) => [
      `    <key>${escapeXmlText(k)}</key>`,
      `    <string>${escapeXmlText(v)}</string>`,
    ]),
    `  </dict>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${escapeXmlText(homeDir)}</string>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `  <key>ExitTimeOut</key>`,
    `  <integer>90</integer>`,
    `  <key>ProcessType</key>`,
    `  <string>Interactive</string>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXmlText(logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXmlText(logPath)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

export function renderSystemdUnit({
  program,
  hubHome,
  port,
  logPath = path.join(hubHome, "boot-service.log"),
}: {
  program: readonly string[];
  hubHome: string;
  port: number;
  logPath?: string;
}): string {
  const fullProgram = [...program, "--home", hubHome, "--port", String(port)];
  return [
    "[Unit]",
    "Description=T3 Hub local daemon",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=%h",
    `Environment=T3_HUB_HOME=${quoteSystemdValue(hubHome)}`,
    `Environment=T3_HUB_PORT=${quoteSystemdValue(String(port))}`,
    `ExecStart=${fullProgram.map(quoteSystemdValue).join(" ")}`,
    "KillMode=mixed",
    "OOMPolicy=continue",
    "Restart=always",
    "RestartSec=5",
    `StandardOutput=append:${escapeSystemdSpecifiers(logPath)}`,
    `StandardError=append:${escapeSystemdSpecifiers(logPath)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function getBootServiceUnitPath({
  platform = process.platform,
  hubHome = getHubHome(),
  homeDir = os.homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME || "",
}: {
  platform?: NodeJS.Platform;
  hubHome?: string;
  homeDir?: string;
  xdgConfigHome?: string;
} = {}): string | null {
  if (platform === "win32") return path.join(hubHome, WINDOWS_TASK_FILE);
  if (platform === "darwin") return path.join(homeDir, "Library", "LaunchAgents", LAUNCHD_PLIST_FILE);
  if (platform === "linux") {
    const cfg = path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(homeDir, ".config");
    return path.join(cfg, "systemd", "user", SYSTEMD_UNIT_FILE);
  }
  return null;
}

async function runCmd(
  command: string,
  args: string[],
  { optional = false, timeout = 15_000 }: { optional?: boolean; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string; failed?: boolean }> {
  try {
    const res = await execFileAsync(command, args, { windowsHide: true, timeout });
    return { stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    if (optional) return { stdout: e?.stdout || "", stderr: e?.stderr || "", failed: true };
    const detail = String(e?.stderr || e?.stdout || e?.message || err).trim();
    throw new Error(`${command} ${args.join(" ")} failed: ${detail}`);
  }
}

async function waitForHealth(hubUrl: string, wantHealthy: boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await isHubHealthy(hubUrl, 600);
    if (ok === wantHealthy) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function shutdownDaemonHttp(hubUrl: string): Promise<void> {
  try {
    await fetch(`${hubUrl}/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) });
  } catch {}
}

export async function getBootServiceStatus({
  platform = process.platform,
  hubHome = getHubHome(),
  port = getHubPort(),
  hubUrl = getHubUrl(port),
}: BootServiceOptions = {}): Promise<BootServiceStatus> {
  const unitPath = getBootServiceUnitPath({ platform, hubHome });
  const running = await isHubHealthy(hubUrl);

  if (platform === "win32") {
    const taskName = getWindowsTaskName(port);
    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    const q = await runCmd(schtasks, ["/Query", "/TN", taskName, "/XML"], { optional: true });
    const installed = !q.failed && /<Task\b/i.test(q.stdout || "");
    const enabled = installed && !serviceTaskIsDisabled(q.stdout || "");
    const logonTrigger = installed && /<LogonTrigger\b/i.test(q.stdout || "");
    return { kind: "schtasks", taskName, unitPath, installed, enabled, logonTrigger, running };
  }

  if (platform === "darwin") {
    const installed = Boolean(unitPath && fs.existsSync(unitPath));
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const target = `gui/${uid}/${LAUNCHD_LABEL}`;
    const q = await runCmd("launchctl", ["print", target], { optional: true });
    return {
      kind: "launchd",
      label: LAUNCHD_LABEL,
      unitPath,
      installed,
      enabled: installed && !q.failed,
      logonTrigger: installed,
      running,
    };
  }

  if (platform === "linux") {
    const installed = Boolean(unitPath && fs.existsSync(unitPath));
    const en = await runCmd("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT_FILE], { optional: true });
    const isEnabled = !en.failed && String(en.stdout || "").trim() === "enabled";
    return {
      kind: "systemd",
      unit: SYSTEMD_UNIT_FILE,
      unitPath,
      installed,
      enabled: isEnabled,
      logonTrigger: isEnabled,
      running,
    };
  }

  return { kind: "unsupported", unitPath: null, installed: false, enabled: false, logonTrigger: false, running };
}

export async function installBootService({
  hubHome = getHubHome(),
  port = getHubPort(),
  hubUrl = getHubUrl(port),
}: BootServiceOptions = {}): Promise<BootServiceStatus> {
  const platform = process.platform;
  const program = [resolveStableExecPath(), DAEMON_PATH];
  const unitPath = getBootServiceUnitPath({ platform, hubHome });
  if (!unitPath) {
    throw new Error(`Boot service supports Windows, macOS, and Linux (current: ${platform}).`);
  }
  ensureDir(path.dirname(unitPath));
  ensureDir(hubHome);

  if (platform === "win32") {
    const taskName = getWindowsTaskName(port);
    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    const xml = renderWindowsBootTask({ program, hubHome, port });
    fs.writeFileSync(unitPath, `\uFEFF${xml}`, "utf16le");
    await runCmd(schtasks, ["/Create", "/XML", unitPath, "/TN", taskName, "/F"]);
    if (!(await isHubHealthy(hubUrl))) {
      await runCmd(schtasks, ["/Run", "/TN", taskName]);
      await waitForHealth(hubUrl, true, 12_000);
    }
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  if (platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const domain = `gui/${uid}`;
    const target = `${domain}/${LAUNCHD_LABEL}`;
    const plist = renderLaunchdPlist({ program, hubHome, port });
    fs.writeFileSync(unitPath, plist, "utf8");
    await runCmd("launchctl", ["bootout", "--wait", target], { optional: true, timeout: 30_000 });
    await runCmd("launchctl", ["enable", target], { optional: true });
    await runCmd("launchctl", ["bootstrap", domain, unitPath]);
    await waitForHealth(hubUrl, true, 12_000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  if (platform === "linux") {
    const unit = renderSystemdUnit({ program, hubHome, port });
    fs.writeFileSync(unitPath, unit, "utf8");
    await runCmd("systemctl", ["--user", "daemon-reload"]);
    await runCmd("systemctl", ["--user", "enable", SYSTEMD_UNIT_FILE]);
    await runCmd("systemctl", ["--user", "reset-failed", SYSTEMD_UNIT_FILE], { optional: true });
    await runCmd("systemctl", ["--user", "restart", SYSTEMD_UNIT_FILE]);
    await waitForHealth(hubUrl, true, 12_000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  throw new Error(`Unsupported platform: ${platform}`);
}

export async function startBootService({
  hubHome = getHubHome(),
  port = getHubPort(),
  hubUrl = getHubUrl(port),
}: BootServiceOptions = {}): Promise<BootServiceStatus> {
  const platform = process.platform;
  const st = await getBootServiceStatus({ platform, hubHome, port, hubUrl });

  if (platform === "win32" && st.installed && st.taskName) {
    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    if (st.unitPath && fs.existsSync(st.unitPath)) {
      await runCmd(schtasks, ["/Create", "/XML", st.unitPath, "/TN", st.taskName, "/F"]);
    }
    await runCmd(schtasks, ["/Run", "/TN", st.taskName]);
    await waitForHealth(hubUrl, true, 12_000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }
  if (platform === "darwin" && st.installed && st.unitPath) {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const domain = `gui/${uid}`;
    const target = `${domain}/${LAUNCHD_LABEL}`;
    await runCmd("launchctl", ["enable", target], { optional: true });
    await runCmd("launchctl", ["bootstrap", domain, st.unitPath], { optional: true });
    await runCmd("launchctl", ["kickstart", "-k", target], { optional: true });
    await waitForHealth(hubUrl, true, 12_000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }
  if (platform === "linux" && st.installed) {
    await runCmd("systemctl", ["--user", "reset-failed", SYSTEMD_UNIT_FILE], { optional: true });
    await runCmd("systemctl", ["--user", "start", SYSTEMD_UNIT_FILE]);
    await waitForHealth(hubUrl, true, 12_000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  await ensureHubRunning({ port, hubHome, hubUrl });
  return getBootServiceStatus({ platform, hubHome, port, hubUrl });
}

export async function stopBootService({
  hubHome = getHubHome(),
  port = getHubPort(),
  hubUrl = getHubUrl(port),
}: BootServiceOptions = {}): Promise<BootServiceStatus> {
  const platform = process.platform;
  const st = await getBootServiceStatus({ platform, hubHome, port, hubUrl });

  if (platform === "win32") {
    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    if (st.installed && st.taskName && st.unitPath && fs.existsSync(st.unitPath)) {
      const rawBuf = fs.readFileSync(st.unitPath);
      const xml =
        rawBuf[0] === 0xff && rawBuf[1] === 0xfe
          ? rawBuf.subarray(2).toString("utf16le")
          : rawBuf.toString("utf8");
      const disabledPath = path.join(os.tmpdir(), `t3-hub-disabled-${process.pid}-${Date.now()}.xml`);
      fs.writeFileSync(disabledPath, `\uFEFF${disabledServiceTask(xml)}`, "utf16le");
      try {
        await runCmd(schtasks, ["/Create", "/XML", disabledPath, "/TN", st.taskName, "/F"], {
          optional: true,
        });
      } finally {
        try {
          fs.unlinkSync(disabledPath);
        } catch {}
      }
    }
    await shutdownDaemonHttp(hubUrl);
    await waitForHealth(hubUrl, false, 6000);
    if (st.installed && st.taskName) {
      await runCmd(schtasks, ["/End", "/TN", st.taskName], { optional: true });
    }
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  if (platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const target = `gui/${uid}/${LAUNCHD_LABEL}`;
    if (st.installed) {
      await runCmd("launchctl", ["bootout", "--wait", target], { optional: true, timeout: 30_000 });
    }
    await shutdownDaemonHttp(hubUrl);
    await waitForHealth(hubUrl, false, 6000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  if (platform === "linux") {
    if (st.installed) {
      await runCmd("systemctl", ["--user", "stop", SYSTEMD_UNIT_FILE], { optional: true });
    }
    await shutdownDaemonHttp(hubUrl);
    await waitForHealth(hubUrl, false, 6000);
    return getBootServiceStatus({ platform, hubHome, port, hubUrl });
  }

  await shutdownDaemonHttp(hubUrl);
  return getBootServiceStatus({ platform, hubHome, port, hubUrl });
}

export async function restartBootService(opts: BootServiceOptions = {}): Promise<BootServiceStatus> {
  await stopBootService(opts);
  return startBootService(opts);
}

export async function uninstallBootService({
  hubHome = getHubHome(),
  port = getHubPort(),
  hubUrl = getHubUrl(port),
}: BootServiceOptions = {}): Promise<BootServiceStatus> {
  const platform = process.platform;
  const st = await stopBootService({ hubHome, port, hubUrl });

  if (platform === "win32") {
    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    if (st.installed && st.taskName) {
      await runCmd(schtasks, ["/Delete", "/TN", st.taskName, "/F"], { optional: true });
    }
    if (st.unitPath && fs.existsSync(st.unitPath)) {
      try {
        fs.unlinkSync(st.unitPath);
      } catch {}
    }
  } else if (platform === "darwin") {
    if (st.unitPath && fs.existsSync(st.unitPath)) {
      try {
        fs.unlinkSync(st.unitPath);
      } catch {}
    }
  } else if (platform === "linux") {
    await runCmd("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_FILE], { optional: true });
    if (st.unitPath && fs.existsSync(st.unitPath)) {
      try {
        fs.unlinkSync(st.unitPath);
      } catch {}
    }
    await runCmd("systemctl", ["--user", "daemon-reload"], { optional: true });
  }

  return getBootServiceStatus({ platform, hubHome, port, hubUrl });
}
