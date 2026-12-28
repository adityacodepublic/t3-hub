import path from "node:path";
import { ensureHubRunning } from "./bootstrap.mjs";
import { assertLoopbackUrl, getHubHome, getHubPort, getHubUrl } from "./config.mjs";

function resolveOptions(opts = {}) {
  const hubUrl = opts.hubUrl
    ? assertLoopbackUrl(opts.hubUrl, "hubUrl")
    : opts.port !== undefined
      ? getHubUrl(opts.port)
      : getHubUrl();
  const port = opts.port ?? Number(new URL(hubUrl).port || 4101);
  const hubHome = getHubHome(opts.hubHome);
  return { port, hubUrl, hubHome };
}

async function hubFetch(endpoint, { method = "GET", body, ...opts } = {}) {
  const { port, hubUrl, hubHome } = resolveOptions(opts);
  const doFetch = () =>
    fetch(`${hubUrl}${endpoint}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: opts.signal,
    });

  let res;
  try {
    res = await doFetch();
  } catch (err) {
    if (opts.autoStart === false) throw err;
    const ok = await ensureHubRunning({ port, hubHome, hubUrl });
    if (!ok) {
      throw new Error(`t3-hub daemon could not start at ${hubUrl}: ${err?.message || err}`);
    }
    res = await doFetch();
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `t3-hub ${method} ${endpoint} failed (${res.status})`);
  }
  return data;
}

export async function getHubStatus(opts = {}) {
  return hubFetch("/health", { method: "GET", ...opts });
}

export async function startT3Auth(opts = {}) {
  return hubFetch("/api/t3/auth/start", { method: "POST", ...opts });
}

export async function discoverT3(opts = {}) {
  return hubFetch("/t3/discover", { method: "GET", ...opts });
}

export async function callT3(name, args = {}, opts = {}) {
  const res = await hubFetch("/t3/call", {
    method: "POST",
    body: { name, args },
    ...opts,
  });
  return res.result;
}

export async function sendToThread({ threadId, message, mode = "auto", clientRequestId }, opts = {}) {
  return hubFetch("/t3/send", {
    method: "POST",
    body: { threadId, message, mode, ...(clientRequestId ? { clientRequestId } : {}) },
    ...opts,
  });
}

export async function emitEvent(type, data = {}, opts = {}) {
  const res = await hubFetch("/events/emit", {
    method: "POST",
    body: { type, data },
    ...opts,
  });
  return res.event;
}

export async function ensureService(scriptPath, opts = {}) {
  const absScript = path.resolve(opts.cwd || process.cwd(), scriptPath);
  const res = await hubFetch("/services/register", {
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
const ssePools = new Map();

function getSsePool(opts) {
  const { port, hubUrl, hubHome } = resolveOptions(opts);
  let pool = ssePools.get(hubUrl);
  if (pool) return pool;

  const listeners = new Set();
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
        let res;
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
            let envelope;
            try {
              envelope = JSON.parse(raw);
            } catch {
              continue;
            }
            for (const sub of Array.from(listeners)) {
              if (!sub.matches(envelope.type)) continue;
              try {
                await sub.handler(envelope.data, envelope);
              } catch (err) {
                console.error("[t3-hub] useT3Event handler error:", err?.message || err);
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
 * React useEffect-like subscription to live T3 Code (and custom) events via t3-hub.
 *
 * - When called in a standalone script run directly (`node watch.mjs`) outside `t3-hub`,
 *   auto-starts `t3-hub`, registers this script so `t3-hub` keeps it alive outside T3's
 *   session kill scope, and exits cleanly.
 * - When running under `t3-hub` (`T3_HUB_MANAGED=1`) or with `{ foreground: true }` /
 *   `T3_HUB_FOREGROUND=1`, stays connected to `t3-hub`'s SSE stream and invokes `handler(data, envelope)`.
 * - Returns an `unsubscribe()` cleanup function.
 */
export function useT3Event(typeOrTypes, handler, opts = {}) {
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
            cmd: opts.cmd || process.execPath,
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
          console.error(`[t3-hub] Failed to register watcher:`, err?.message || err);
          process.exit(1);
        }
      });
    }
    return () => {};
  }

  const wanted = Array.isArray(typeOrTypes) ? typeOrTypes : [typeOrTypes || "*"];
  const wantedSet = new Set(wanted.map(String));
  const matches = (t) => wantedSet.has("*") || wantedSet.has(t);

  const pool = getSsePool(opts);
  const sub = { matches, handler };
  pool.listeners.add(sub);

  return () => {
    pool.listeners.delete(sub);
    if (pool.listeners.size === 0) {
      pool.stop();
    }
  };
}
