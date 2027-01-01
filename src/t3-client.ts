import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  T3_UPSTREAM_REPO,
  assertLoopbackUrl,
  detectT3McpUrl,
  getHubHome,
  getHubUrl,
  readJsonFile,
  resolveT3CliPath,
  writeJsonFile,
} from "./config.ts";

const EXPIRING_SOON_MS = 3 * 24 * 60 * 60 * 1000;
const MCP_EVENTS_PROTOCOL_VERSION = "2026-07-28";

export interface HubEventEnvelope<T = Record<string, unknown>> {
  source: "t3" | "custom";
  type: string;
  eventId: string | null;
  cursor: string | null;
  receivedAt: string;
  data: T;
}

export interface StoredOAuth {
  accessToken: string;
  tokenType: string;
  scope: string | null;
  expiresAt: string | null;
  savedAt?: string;
}

export interface T3ClientStatus {
  mcpUrl: string;
  mode: "mcp-oauth" | "cli-fallback";
  oauthConnected: boolean;
  authStatus: "valid" | "unauthenticated" | "expired" | "expiring_soon";
  oauthExpiresAt: string | null;
  expiresInDays: number | null;
  authWarning: string | null;
  eventStreamStatus: string;
  eventStreamMode: "stream" | "none";
  subscribedEvents: string[];
  pendingOAuthUrl: string | null;
}

export interface T3DiscoverEvent {
  name: string;
  description?: string;
  [key: string]: unknown;
}

export interface T3DiscoverTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface T3DiscoverResult {
  mcpUrl: string;
  oauthConnected: boolean;
  upstreamDocsRepo: string;
  note: string;
  authWarning?: string | null;
  events: T3DiscoverEvent[];
  eventsError?: string;
  tools: T3DiscoverTool[];
  toolsError?: string;
}

export interface SendToThreadInput {
  threadId: string;
  message: string;
  mode?: "auto" | "queue" | "restart";
  clientRequestId?: string;
}

export interface SendToThreadResult {
  delivered: boolean;
  via: "mcp-oauth" | "cli-fallback";
  result: unknown;
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseSseJsonMessages(rawText: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      out.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {}
  }
  return out;
}

export class LocalT3Client {
  hubHome: string;
  hubUrl: string;
  mcpUrl: string;
  origin: string;
  clientName: string;
  oauthFile: string;
  auth: StoredOAuth | null;
  client: Client | null = null;
  connecting: Promise<Client> | null = null;
  pendingOAuth: { authorizeUrl: string; callbackUrl: string; server: http.Server } | null = null;

  eventListeners = new Set<(envelope: HubEventEnvelope) => unknown>();
  disconnectListeners = new Set<(err: unknown) => void>();
  eventAbort: AbortController | null = null;
  eventStatus = "idle";
  streamMode: "stream" | "none" = "none";
  subscribedEvents: string[] = [];
  cursors = new Map<string, string>();

  constructor({
    hubHome = getHubHome(),
    hubUrl = getHubUrl(),
    mcpUrl = detectT3McpUrl(),
    clientName = "t3-hub",
  }: {
    hubHome?: string;
    hubUrl?: string;
    mcpUrl?: string;
    clientName?: string;
  } = {}) {
    this.hubHome = hubHome;
    this.hubUrl = hubUrl;
    this.mcpUrl = assertLoopbackUrl(mcpUrl, "T3_MCP_URL");
    this.origin = new URL(this.mcpUrl).origin;
    this.clientName = clientName;
    this.oauthFile = path.join(this.hubHome, "t3-oauth.json");
    this.auth = readJsonFile<StoredOAuth | null>(this.oauthFile, null);
  }

  reloadAuthFromDisk(): void {
    this.auth = readJsonFile<StoredOAuth | null>(this.oauthFile, null);
  }

  async setMcpUrl(newUrl: string): Promise<boolean> {
    const normalized = assertLoopbackUrl(newUrl, "T3_MCP_URL");
    if (normalized === this.mcpUrl) return false;
    this.mcpUrl = normalized;
    this.origin = new URL(normalized).origin;
    this.cursors.clear();
    await this.resetConnection();
    if (this.eventAbort) {
      this.stopEventStream();
      this.startEventStream();
    }
    return true;
  }

  getStatus(): T3ClientStatus {
    const hasToken = Boolean(this.auth?.accessToken);
    const expiresMs = this.auth?.expiresAt ? Date.parse(this.auth.expiresAt) : null;
    const remainingMs = expiresMs !== null && Number.isFinite(expiresMs) ? expiresMs - Date.now() : null;
    const expired = remainingMs !== null && remainingMs <= 60_000;
    const expiringSoon =
      hasToken && !expired && remainingMs !== null && remainingMs <= EXPIRING_SOON_MS;
    const expiresInDays =
      remainingMs !== null ? Math.max(0, Math.round((remainingMs / 86_400_000) * 10) / 10) : null;

    let authStatus: T3ClientStatus["authStatus"] = "valid";
    let authWarning: string | null = null;
    if (!hasToken) {
      authStatus = "unauthenticated";
      authWarning = `Local T3 OAuth is not connected (running in cli-fallback without live MCP events). Run 't3-hub auth' or POST ${this.hubUrl}/api/t3/auth/start and open the returned authorizeUrl.`;
    } else if (expired) {
      authStatus = "expired";
      authWarning = `Local T3 OAuth token expired on ${this.auth?.expiresAt}. Run 't3-hub auth' to re-authorize.`;
    } else if (expiringSoon) {
      authStatus = "expiring_soon";
      authWarning = `Local T3 OAuth token expires in ${expiresInDays} day(s) (${this.auth?.expiresAt}). Run 't3-hub auth' soon.`;
    }

    return {
      mcpUrl: this.mcpUrl,
      mode: hasToken && !expired ? "mcp-oauth" : "cli-fallback",
      oauthConnected: hasToken && !expired,
      authStatus,
      oauthExpiresAt: this.auth?.expiresAt ?? null,
      expiresInDays,
      authWarning,
      eventStreamStatus: this.eventStatus,
      eventStreamMode: this.streamMode,
      subscribedEvents: [...this.subscribedEvents],
      pendingOAuthUrl: this.pendingOAuth?.authorizeUrl ?? null,
    };
  }

  async startLocalOAuth(): Promise<{ authorizeUrl: string; callbackUrl: string; status: string }> {
    if (this.pendingOAuth) {
      return {
        authorizeUrl: this.pendingOAuth.authorizeUrl,
        callbackUrl: this.pendingOAuth.callbackUrl,
        status: "pending",
      };
    }

    this.mcpUrl = detectT3McpUrl();
    this.origin = new URL(this.mcpUrl).origin;

    const metaRes = await fetch(`${this.origin}/.well-known/oauth-authorization-server`);
    if (!metaRes.ok) {
      throw new Error(
        `Could not fetch T3 OAuth metadata from ${this.origin}/.well-known/oauth-authorization-server (${metaRes.status})`,
      );
    }
    const meta = (await metaRes.json()) as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };

    let resolveCode!: (code: string) => void;
    let rejectCode!: (err: Error) => void;
    const codePromise = new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });

    const expectedState = base64Url(crypto.randomBytes(16));

    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== "/callback") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const code = u.searchParams.get("code");
        const state = u.searchParams.get("state");
        const error = u.searchParams.get("error");
        if (error) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(`<h3>T3 Hub OAuth failed: ${error}</h3>`);
          rejectCode(new Error(`OAuth error: ${error}`));
          return;
        }
        if (!code || state !== expectedState) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end("<h3>Invalid OAuth state or missing code.</h3>");
          rejectCode(new Error("Invalid OAuth callback state or missing code"));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<h2>T3 Hub connected locally!</h2><p>You can close this tab. Shared MCP events and T3 tools are now live.</p>",
        );
        resolveCode(code);
      } catch (err) {
        rejectCode(err instanceof Error ? err : new Error(String(err)));
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address() as AddressInfo;
    const callbackUrl = `http://127.0.0.1:${addr.port}/callback`;

    const regRes = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "T3 Hub",
        redirect_uris: [callbackUrl],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!regRes.ok) {
      server.close();
      throw new Error(`T3 OAuth client registration failed (${regRes.status}): ${await regRes.text()}`);
    }
    const reg = (await regRes.json()) as { client_id: string };

    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", callbackUrl);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", expectedState);
    authUrl.searchParams.set("resource", this.mcpUrl);
    authUrl.searchParams.set("scope", "orchestration:read orchestration:operate");

    const authorizeUrl = authUrl.toString();
    this.pendingOAuth = { authorizeUrl, callbackUrl, server };

    const timeout = setTimeout(() => {
      rejectCode(new Error("OAuth approval timed out after 10 minutes"));
    }, 10 * 60_000);

    codePromise
      .then(async (code) => {
        clearTimeout(timeout);
        const body = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callbackUrl,
          client_id: reg.client_id,
          code_verifier: codeVerifier,
          resource: this.mcpUrl,
        });
        const tokRes = await fetch(meta.token_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        });
        if (!tokRes.ok) {
          throw new Error(`Token exchange failed (${tokRes.status}): ${await tokRes.text()}`);
        }
        const tok = (await tokRes.json()) as {
          access_token: string;
          token_type?: string;
          scope?: string;
          expires_in?: number;
        };
        const expiresAt = tok.expires_in
          ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString()
          : null;
        this.auth = {
          accessToken: tok.access_token,
          tokenType: tok.token_type || "Bearer",
          scope: tok.scope || null,
          expiresAt,
          savedAt: new Date().toISOString(),
        };
        writeJsonFile(this.oauthFile, this.auth, { secret: true });
        await this.resetConnection();
        this.stopEventStream();
        this.startEventStream();
      })
      .catch((err) => {
        console.error("[t3-hub] OAuth flow ended:", (err as Error)?.message || err);
      })
      .finally(() => {
        clearTimeout(timeout);
        try {
          server.close();
        } catch {}
        this.pendingOAuth = null;
      });

    return { authorizeUrl, callbackUrl, status: "pending" };
  }

  async resetConnection(): Promise<void> {
    if (this.client) {
      try {
        await this.client.close();
      } catch {}
      this.client = null;
    }
  }

  async ensureMcpClient(): Promise<Client | null> {
    if (!this.auth?.accessToken) return null;
    if (this.auth.expiresAt && Date.now() >= Date.parse(this.auth.expiresAt) - 60_000) {
      return null;
    }
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${this.auth!.accessToken}`,
          },
        },
      });
      const client = new Client(
        { name: this.clientName, version: "0.3.1" },
        { capabilities: {} },
      );
      await client.connect(transport);
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  private async _rawEventsRpc(
    method: string,
    params: Record<string, unknown> = {},
    { signal, mcpName }: { signal?: AbortSignal; mcpName?: string } = {},
  ): Promise<Record<string, any>> {
    if (!this.auth?.accessToken) {
      throw new Error("T3 OAuth is not connected. Run 't3-hub auth' first.");
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${this.auth.accessToken}`,
      "mcp-method": method,
      "mcp-protocol-version": MCP_EVENTS_PROTOCOL_VERSION,
      ...(mcpName ? { "mcp-name": mcpName } : {}),
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now() + Math.floor(Math.random() * 1000),
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/events": {} },
          },
          "io.modelcontextprotocol/clientInfo": { name: this.clientName, version: "0.3.1" },
        },
      },
    });
    const res = await fetch(this.mcpUrl, { method: "POST", headers, body, signal });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`T3 MCP ${method} failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const ct = res.headers.get("content-type") || "";
    const text = await res.text();
    if (ct.includes("text/event-stream")) {
      const msgs = parseSseJsonMessages(text);
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].result !== undefined || msgs[i].error !== undefined) return msgs[i];
      }
      return {};
    }
    return JSON.parse(text) as Record<string, any>;
  }

  async listEvents({ signal }: { signal?: AbortSignal } = {}): Promise<T3DiscoverEvent[]> {
    const res = await this._rawEventsRpc("events/list", {}, { signal });
    if (res?.error) {
      throw new Error(res.error.message || `events/list error (${res.error.code})`);
    }
    return (res?.result?.events || []) as T3DiscoverEvent[];
  }

  async listTools(): Promise<T3DiscoverTool[]> {
    const client = await this.ensureMcpClient();
    if (!client) {
      throw new Error("T3 OAuth is not connected. Run 't3-hub auth' first.");
    }
    const res = await client.listTools();
    return (res?.tools || []) as unknown as T3DiscoverTool[];
  }

  async discover(): Promise<T3DiscoverResult> {
    const status = this.getStatus();
    const base = {
      mcpUrl: this.mcpUrl,
      oauthConnected: status.oauthConnected,
      upstreamDocsRepo: T3_UPSTREAM_REPO,
      note: `Live schema queried directly from your running T3 Code server. For optional conceptual reading, see ${T3_UPSTREAM_REPO}.`,
    };
    if (!status.oauthConnected) {
      return {
        ...base,
        authWarning: status.authWarning,
        events: [],
        tools: [],
      };
    }
    const [eventsRes, toolsRes] = await Promise.allSettled([this.listEvents(), this.listTools()]);
    return {
      ...base,
      events: eventsRes.status === "fulfilled" ? eventsRes.value : [],
      eventsError:
        eventsRes.status === "rejected"
          ? String((eventsRes.reason as Error)?.message || eventsRes.reason)
          : undefined,
      tools: toolsRes.status === "fulfilled" ? toolsRes.value : [],
      toolsError:
        toolsRes.status === "rejected"
          ? String((toolsRes.reason as Error)?.message || toolsRes.reason)
          : undefined,
    };
  }

  async callMcpTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const client = await this.ensureMcpClient();
    if (!client) return null;
    try {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: unknown;
        content?: Array<{ type: string; text?: string }>;
      };
      if (result.isError) {
        const text =
          result.content?.map((c) => (c.type === "text" ? c.text || "" : "")).join("\n") ||
          "T3 MCP tool error";
        throw new Error(text);
      }
      if (result.structuredContent !== undefined) return result.structuredContent;
      const text =
        result.content?.map((c) => (c.type === "text" ? c.text || "" : "")).join("\n") || "";
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    } catch (err) {
      if (String((err as Error)?.message || "").match(/401|invalid_token|unauthorized/i)) {
        await this.resetConnection();
        return null;
      }
      await this.resetConnection();
      throw err;
    }
  }

  async sendToThread({
    threadId,
    message,
    mode = "auto",
    clientRequestId,
  }: SendToThreadInput): Promise<SendToThreadResult> {
    if (this.auth?.accessToken) {
      try {
        const res = await this.callMcpTool("t3_thread_send", {
          threadId,
          message,
          mode,
          ...(clientRequestId ? { clientRequestId } : {}),
        });
        if (res !== null) {
          return { delivered: true, via: "mcp-oauth", result: res };
        }
      } catch (err) {
        const msg = String((err as Error)?.message || err);
        if (mode === "restart" && /no running turn that can be restarted/i.test(msg)) {
          try {
            const retryRes = await this.callMcpTool("t3_thread_send", {
              threadId,
              message,
              mode: "auto",
              ...(clientRequestId ? { clientRequestId: `${clientRequestId}:idle` } : {}),
            });
            if (retryRes !== null) {
              return { delivered: true, via: "mcp-oauth", result: retryRes };
            }
          } catch {}
        } else {
          console.error(
            `[t3-hub] MCP t3_thread_send failed for ${threadId}, falling back to CLI:`,
            msg,
          );
        }
      }
    }

    const cliPath = resolveT3CliPath();
    const cliArgs = ["thread", "send", threadId, "-", "--json"];
    const stdout = await new Promise<string>((resolve, reject) => {
      const child =
        process.platform === "win32" && /\.cmd$/i.test(cliPath)
          ? spawn("cmd.exe", ["/c", cliPath, ...cliArgs], {
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            })
          : spawn(cliPath, cliArgs, {
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error("t3 thread send timed out after 30s"));
      }, 30_000);
      child.stdout?.on("data", (d: Buffer) => out.push(d));
      child.stderr?.on("data", (d: Buffer) => err.push(d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const stdoutText = Buffer.concat(out).toString("utf8").trim();
        const stderrText = Buffer.concat(err).toString("utf8").trim();
        if (code !== 0) {
          return reject(new Error(stderrText || stdoutText || `t3 thread send exited ${code}`));
        }
        resolve(stdoutText);
      });
      child.stdin?.end(message, "utf8");
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = { raw: stdout };
    }
    return { delivered: true, via: "cli-fallback", result: parsed };
  }

  onEvent(fn: (envelope: HubEventEnvelope) => unknown): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onStreamDisconnect(fn: (err: unknown) => void): () => void {
    this.disconnectListeners.add(fn);
    return () => this.disconnectListeners.delete(fn);
  }

  private _notifyDisconnect(err: unknown): void {
    for (const fn of this.disconnectListeners) {
      try {
        fn(err);
      } catch {}
    }
  }

  private async _notifyListeners(envelope: HubEventEnvelope): Promise<void> {
    for (const fn of this.eventListeners) {
      try {
        await fn(envelope);
      } catch (err) {
        console.error("[t3-hub] event listener error:", (err as Error)?.message || err);
      }
    }
  }

  startEventStream(): void {
    if (!this.auth?.accessToken) return;
    if (this.eventAbort) return;
    const ac = new AbortController();
    this.eventAbort = ac;
    this._runStreamsManager(ac.signal).catch((err) => {
      if (!ac.signal.aborted) {
        console.error("[t3-hub] event stream manager exited:", (err as Error)?.message || err);
      }
    });
  }

  stopEventStream(): void {
    if (this.eventAbort) {
      this.eventAbort.abort();
      this.eventAbort = null;
    }
    this.eventStatus = "idle";
    this.streamMode = "none";
    this.subscribedEvents = [];
  }

  private async _discoverEventNames(signal: AbortSignal): Promise<string[]> {
    let backoffMs = 1000;
    while (!signal.aborted) {
      try {
        const listed = await this.listEvents({ signal });
        const names = listed
          .map((e) => e?.name)
          .filter((n): n is string => typeof n === "string" && n.length > 0);
        if (names.length > 0) return names;
      } catch (err) {
        if (signal.aborted) return [];
        this.eventStatus = "retrying";
        this._notifyDisconnect(err);
      }
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 5_000);
    }
    return [];
  }

  private async _runStreamsManager(signal: AbortSignal): Promise<void> {
    this.eventStatus = "connecting";
    const names = await this._discoverEventNames(signal);
    if (signal.aborted || names.length === 0) return;
    this.subscribedEvents = names;
    await Promise.all(names.map((name) => this._streamSingleEventType(name, signal)));
  }

  private async _streamSingleEventType(name: string, signal: AbortSignal): Promise<void> {
    let backoffMs = 1500;
    while (!signal.aborted) {
      try {
        const cursor = this.cursors.has(name) ? this.cursors.get(name)! : null;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${this.auth!.accessToken}`,
          "mcp-method": "events/stream",
          "mcp-protocol-version": MCP_EVENTS_PROTOCOL_VERSION,
          "mcp-name": name,
        };
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now() + Math.floor(Math.random() * 10000),
          method: "events/stream",
          params: {
            name,
            arguments: { includeSubagentChildren: true },
            cursor,
            heartbeatMs: 30_000,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { "io.modelcontextprotocol/events": {} },
              },
              "io.modelcontextprotocol/clientInfo": { name: this.clientName, version: "0.3.1" },
            },
          },
        });

        const res = await fetch(this.mcpUrl, { method: "POST", headers, body, signal });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (res.status === 401 || res.status === 403) {
            this.eventStatus = "auth_error";
            throw new Error(`Auth rejected (${res.status})`);
          }
          throw new Error(`events/stream ${name} HTTP ${res.status}: ${text.slice(0, 160)}`);
        }

        const ct = res.headers.get("content-type") || "";
        if (!ct.includes("text/event-stream") || !res.body) {
          const text = await res.text().catch(() => "");
          let parsed: { error?: { code?: number; message?: string } } | null = null;
          try {
            parsed = JSON.parse(text);
          } catch {}
          throw new Error(parsed?.error?.message || `Unexpected content-type for events/stream: ${ct}`);
        }

        this.streamMode = "stream";
        this.eventStatus = "live";
        backoffMs = 1500;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            let msg: Record<string, any>;
            try {
              msg = JSON.parse(raw);
            } catch {
              continue;
            }
            if (msg?.method === "notifications/events/active") {
              if (msg.params?.cursor) this.cursors.set(name, msg.params.cursor);
            } else if (msg?.method === "notifications/events/heartbeat") {
              if (msg.params?.cursor) this.cursors.set(name, msg.params.cursor);
            } else if (msg?.method === "notifications/events/event") {
              const p = msg.params || {};
              if (p.cursor) this.cursors.set(name, p.cursor);
              const payload = (p.data ?? p) as Record<string, unknown>;
              await this._notifyListeners({
                source: "t3",
                type: (p.name || payload?.type || name) as string,
                eventId: (p.eventId || payload?.id || null) as string | null,
                cursor: (p.cursor || null) as string | null,
                receivedAt: new Date().toISOString(),
                data: payload,
              });
            } else if (msg?.method === "notifications/events/terminated") {
              throw new Error(msg.params?.error?.message || "Event stream terminated by T3 server");
            }
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        this.eventStatus = "retrying";
        this._notifyDisconnect(err);
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 5_000);
      }
    }
  }
}
