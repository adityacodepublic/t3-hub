import path from "node:path";
import type { BootServiceStatus } from "./boot-service.ts";
import { ensureHubRunning } from "./bootstrap.ts";
import { assertLoopbackUrl, getHubHome, getHubUrl, resolveStableExecPath } from "./config.ts";
import type { HubStatus, T3ServerState } from "./daemon.ts";
import type { ServiceInfo, ServiceStatus } from "./supervisor.ts";
import type {
  HubEventEnvelope,
  SendToThreadInput,
  SendToThreadResult,
  T3ClientStatus,
  T3DiscoverEvent,
  T3DiscoverResult,
  T3DiscoverTool,
} from "./t3-client.ts";

export interface StartT3AuthResult {
  authorizeUrl: string;
  callbackUrl: string;
  status: string;
}

export interface HubClientOptions {
  port?: number;
  hubUrl?: string;
  hubHome?: string;
  autoStart?: boolean;
  signal?: AbortSignal;
}

export interface EnsureServiceOptions extends HubClientOptions {
  id?: string;
  cwd?: string;
  cmd?: string;
  args?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
  force?: boolean;
}

export interface UseT3EventOptions extends EnsureServiceOptions {
  foreground?: boolean;
  autoRegister?: boolean;
}

export type UseT3EventHandler<T = Record<string, unknown>> = (
  data: T,
  envelope: HubEventEnvelope<T>,
) => unknown;

export type Unsubscribe = () => void;

export type {
  BootServiceStatus,
  HubEventEnvelope,
  HubStatus,
  SendToThreadInput,
  SendToThreadResult,
  ServiceInfo,
  ServiceStatus,
  T3ClientStatus,
  T3DiscoverEvent,
  T3DiscoverResult,
  T3DiscoverTool,
  T3ServerState,
};

interface ResolvedHubOptions {
  port: number;
  hubUrl: string;
  hubHome: string;
}

interface SseSubscription {
  matches: (eventType: string) => boolean;
  handler: UseT3EventHandler<any>;
}

interface SsePool {
  hubUrl: string;
  listeners: Set<SseSubscription>;
  stop: () => void;
}

function resolveOptions(opts: HubClientOptions = {}): ResolvedHubOptions {
  const hubUrl = opts.hubUrl
    ? assertLoopbackUrl(opts.hubUrl, "hubUrl")
    : opts.port !== undefined
      ? getHubUrl(opts.port)
      : getHubUrl();
  const port = opts.port ?? Number(new URL(hubUrl).port || 4101);
  const hubHome = getHubHome(opts.hubHome);
  return { port, hubUrl, hubHome };
}

async function hubFetch<T = Record<string, any>>(
  endpoint: string,
  { method = "GET", body, ...opts }: HubClientOptions & { method?: string; body?: unknown } = {},
): Promise<T> {
  const { port, hubUrl, hubHome } = resolveOptions(opts);
  const doFetch = () =>
    fetch(`${hubUrl}${endpoint}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: opts.signal,
    });

  let res: Response;
  try {
    res = await doFetch();
  } catch (err) {
    if (opts.autoStart === false) throw err;
    const ok = await ensureHubRunning({ port, hubHome, hubUrl });
    if (!ok) {
      throw new Error(`t3-hub daemon could not start at ${hubUrl}: ${(err as Error)?.message || err}`);
    }
    res = await doFetch();
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `t3-hub ${method} ${endpoint} failed (${res.status})`);
  }
  return data as T;
}

/** Fetch daemon health, T3 Code presence, OAuth status, and registered watchers. */
export async function getHubStatus(opts: HubClientOptions = {}): Promise<HubStatus> {
  return hubFetch<HubStatus>("/health", { method: "GET", ...opts });
}

/** Start the local T3 Code OAuth PKCE flow and return the browser `authorizeUrl`. */
export async function startT3Auth(opts: HubClientOptions = {}): Promise<StartT3AuthResult> {
  return hubFetch<StartT3AuthResult>("/api/t3/auth/start", { method: "POST", ...opts });
}

/** Query live `events/list` and `tools/list` from the running T3 Code server. */
export async function discoverT3(opts: HubClientOptions = {}): Promise<T3DiscoverResult> {
  return hubFetch<T3DiscoverResult>("/t3/discover", { method: "GET", ...opts });
}

/** Invoke any T3 Code MCP tool through the hub's shared local OAuth session. */
export async function callT3<T = unknown>(
  name: string,
  args: Record<string, unknown> = {},
  opts: HubClientOptions = {},
): Promise<T> {
  const res = await hubFetch<{ ok: true; result: T }>("/t3/call", {
    method: "POST",
    body: { name, args },
    ...opts,
  });
  return res.result;
}

/** Send a message to a T3 Code thread (`auto`, `queue`, or `restart`) with CLI fallback when unauthenticated. */
export async function sendToThread(
  { threadId, message, mode = "auto", clientRequestId }: SendToThreadInput,
  opts: HubClientOptions = {},
): Promise<SendToThreadResult & { ok: true }> {
  return hubFetch<SendToThreadResult & { ok: true }>("/t3/send", {
    method: "POST",
    body: { threadId, message, mode, ...(clientRequestId ? { clientRequestId } : {}) },
    ...opts,
  });
}

/** Broadcast a custom event onto the hub SSE stream. */
export async function emitEvent<T = Record<string, unknown>>(
  type: string,
  data: T = {} as T,
  opts: HubClientOptions = {},
): Promise<HubEventEnvelope<T>> {
  const res = await hubFetch<{ ok: true; event: HubEventEnvelope<T> }>("/events/emit", {
    method: "POST",
    body: { type, data },
    ...opts,
  });
  return res.event;
}

/** Register and start a background watcher script managed by t3-hub from any directory. */
export async function ensureService(
  scriptPath: string,
  opts: EnsureServiceOptions = {},
): Promise<ServiceInfo> {
  const absScript = path.resolve(opts.cwd || process.cwd(), scriptPath);
  const res = await hubFetch<{ ok: true; service: ServiceInfo }>("/services/register", {
    method: "POST",
    body: {
      script: absScript,
      cwd: opts.cwd ? path.resolve(opts.cwd) : path.dirname(absScript),
      ...(opts.id ? { id: opts.id } : {}),
      ...(opts.cmd ? { cmd: opts.cmd } : {}),
      ...(opts.args ? { args: opts.args } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.force ? { force: true } : {}),
      enabled: opts.enabled !== false,
    },
    ...opts,
  });
  return res.service;
}

// Per-process shared SSE connection pool keyed by hubUrl so multiple useT3Event() calls share 1 stream.
const ssePools = new Map<string, SsePool>();

function getSsePool(opts: HubClientOptions): SsePool {
  const { port, hubUrl, hubHome } = resolveOptions(opts);
  let pool = ssePools.get(hubUrl);
  if (pool) return pool;

  const listeners = new Set<SseSubscription>();
  const ac = new AbortController();

  pool = {
    hubUrl,
    listeners,
    stop() {
      ac.abort();
      ssePools.delete(hubUrl);
    },
  };
  ssePools.set(hubUrl, pool);

  (async () => {
    let backoffMs = 500;
    let hasConnectedOnce = false;
    while (!ac.signal.aborted) {
      if (listeners.size === 0) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      try {
        let res: Response;
        try {
          res = await fetch(`${hubUrl}/events`, {
            headers: { accept: "text/event-stream" },
            signal: ac.signal,
          });
        } catch (err) {
          if (ac.signal.aborted) return;
          if (!hasConnectedOnce && opts.autoStart !== false) {
            await ensureHubRunning({ port, hubHome, hubUrl });
            res = await fetch(`${hubUrl}/events`, {
              headers: { accept: "text/event-stream" },
              signal: ac.signal,
            });
          } else {
            throw err;
          }
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE /events HTTP ${res.status}`);
        }
        hasConnectedOnce = true;
        backoffMs = 500;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        while (!ac.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            let envelope: HubEventEnvelope;
            try {
              envelope = JSON.parse(raw) as HubEventEnvelope;
            } catch {
              continue;
            }
            for (const sub of Array.from(listeners)) {
              if (!sub.matches(envelope.type)) continue;
              try {
                await sub.handler(envelope.data, envelope);
              } catch (err) {
                console.error("[t3-hub] useT3Event handler error:", (err as Error)?.message || err);
              }
            }
          }
        }
      } catch {
        if (ac.signal.aborted) return;
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    }
  })();

  return pool;
}

let scheduledAutoRegister = false;

/**
 * Subscribe to a T3 Code event name, an array of event names, `"*"`, or a custom event.
 *
 * When run directly as a standalone script (`node watch.mjs`), auto-starts `t3-hub`,
 * registers the script as a managed background watcher, and exits cleanly.
 * Pass `{ foreground: true }` or set `T3_HUB_FOREGROUND=1` to stay attached in-process.
 */
export function useT3Event<T = Record<string, unknown>>(
  typeOrTypes: string | readonly string[],
  handler: UseT3EventHandler<T>,
  opts: UseT3EventOptions = {},
): Unsubscribe {
  if (typeof handler !== "function") {
    throw new Error("useT3Event(type, handler) requires a handler function");
  }

  const shouldStayForeground =
    process.env.T3_HUB_MANAGED === "1" ||
    process.env.T3_HUB_FOREGROUND === "1" ||
    opts.foreground === true ||
    opts.autoRegister === false;

  if (!shouldStayForeground) {
    if (process.env.T3CODE_MCP_SERVER === "1") {
      throw new Error(
        "useT3Event() cannot auto-daemonize a stdio MCP server process. Put always-on listeners in a separate script and call ensureService('./watch.mjs') from your MCP server, or pass { foreground: true }.",
      );
    }

    if (!scheduledAutoRegister) {
      scheduledAutoRegister = true;
      const scriptPath = process.argv[1];
      if (!scriptPath) {
        throw new Error(
          "useT3Event() auto-registration requires a script file path (process.argv[1]). Pass { foreground: true } for inline/eval code.",
        );
      }
      queueMicrotask(async () => {
        try {
          const svc = await ensureService(scriptPath, {
            id: opts.id,
            cwd: opts.cwd || process.cwd(),
            cmd: opts.cmd || resolveStableExecPath(),
            args: opts.args ?? process.argv.slice(2),
            env: opts.env,
            force: true,
            port: opts.port,
            hubUrl: opts.hubUrl,
            hubHome: opts.hubHome,
          });
          console.error(
            `[t3-hub] Registered & running live: id="${svc.id}" pid=${svc.pid} (${svc.script})`,
          );
          process.exit(0);
        } catch (err) {
          console.error(`[t3-hub] Failed to register watcher:`, (err as Error)?.message || err);
          process.exit(1);
        }
      });
    }
    return () => {};
  }

  const wanted = Array.isArray(typeOrTypes) ? typeOrTypes : [typeOrTypes || "*"];
  const wantedSet = new Set(wanted.map(String));
  const matches = (t: string): boolean => wantedSet.has("*") || wantedSet.has(t);

  const pool = getSsePool(opts);
  const sub: SseSubscription = { matches, handler };
  pool.listeners.add(sub);

  return () => {
    pool.listeners.delete(sub);
    if (pool.listeners.size === 0) {
      pool.stop();
    }
  };
}
