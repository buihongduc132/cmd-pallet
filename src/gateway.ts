/**
 * cmd-pallet — 2-level local failover HTTP gateway (remote + lazy local FTS5)
 */

import { existsSync, statSync } from "node:fs";
import {
  Agent as HttpAgent,
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  Agent as HttpsAgent,
  request as httpsRequest,
} from "node:https";
import { join } from "node:path";
import { expandHomePath, normalizeGatewayMcpUrl, type TwoLevelConfig } from "./config.ts";
import type { FtsCommandIndex } from "./fts-index.ts";
import type { HealthStatus } from "./mcp-http.ts";

type McpToolsModule = typeof import("./mcp-tools.ts");

const MAX_MCP_BODY_BYTES = 1048576; // 1 MiB

export interface GatewayServerHandle {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

interface UpstreamRequestOptions {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs: number;
  httpAgent?: HttpAgent;
  httpsAgent?: HttpsAgent;
  shouldDiscard?: (statusCode: number) => boolean;
  onResponseStream?: (
    statusCode: number,
    headers: IncomingMessage["headers"],
    upstreamRes: IncomingMessage,
    upstreamReq: ClientRequest
  ) => boolean;
}

type UpstreamResponse =
  | {
      kind: "buffered";
      statusCode: number;
      headers: IncomingMessage["headers"];
      body: Buffer;
      discarded: boolean;
    }
  | {
      kind: "streamed";
      statusCode: number;
      headers: IncomingMessage["headers"];
    };

function getHeaderFirst(
  headers: IncomingMessage["headers"],
  name: string
): string | undefined {
  const val = headers[name];
  if (Array.isArray(val)) return val[0];
  return val;
}

function requestUpstream(opts: UpstreamRequestOptions): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error(`Unsupported upstream protocol: ${parsed.protocol}`));
      return;
    }

    const isHttps = parsed.protocol === "https:";
    const doRequest = isHttps ? httpsRequest : httpRequest;
    const timeoutMs = Math.max(1, opts.timeoutMs || 1200);
    const ctrl = new AbortController();
    let settled = false;
    let activeRes: IncomingMessage | null = null;
    let req: ClientRequest | null = null;
    let timer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (req) {
        req.setTimeout(0);
        req.removeAllListeners("timeout");
      }
    };

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (activeRes && !activeRes.destroyed) {
        activeRes.resume();
      }
      if (req && !req.destroyed) {
        req.destroy();
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const triggerTimeout = (reason: string): void => {
      const err = new Error(reason);
      ctrl.abort(err);
      fail(err);
    };

    timer = setTimeout(() => {
      triggerTimeout(`Upstream request timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    const reqHeaders: Record<string, string> = { ...(opts.headers || {}) };
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, "utf-8");

    if (bodyBuf !== undefined && reqHeaders["content-length"] === undefined) {
      reqHeaders["content-length"] = String(bodyBuf.length);
    }

    const agent = isHttps ? opts.httpsAgent : opts.httpAgent;
    const reqOpts: RequestOptions = {
      method: opts.method,
      headers: reqHeaders,
      signal: ctrl.signal,
      ...(agent ? { agent } : {}),
    };

    req = doRequest(parsed, reqOpts, (res) => {
      activeRes = res;
      const statusCode = res.statusCode ?? 0;

      if (opts.shouldDiscard?.(statusCode)) {
        res.on("error", () => {
          // ignore drain errors on discarded body
        });
        res.resume();
        if (!settled) {
          settled = true;
          clearTimers();
          resolve({
            kind: "buffered",
            statusCode,
            headers: res.headers,
            body: Buffer.alloc(0),
            discarded: true,
          });
        }
        return;
      }

      if (opts.onResponseStream && req && opts.onResponseStream(statusCode, res.headers, res, req)) {
        clearTimers();
        res.socket?.setTimeout(0);
        const finishStream = (): void => {
          if (!settled) {
            settled = true;
            resolve({
              kind: "streamed",
              statusCode,
              headers: res.headers,
            });
          }
        };
        res.once("end", finishStream);
        res.once("close", finishStream);
        res.on("error", () => {
          finishStream();
        });
        return;
      }

      const chunks: Buffer[] = [];
      let completed = false;

      res.on("data", (chunk: Buffer) => {
        if (!settled) chunks.push(chunk);
      });
      res.on("end", () => {
        completed = true;
        if (settled) return;
        settled = true;
        clearTimers();
        resolve({
          kind: "buffered",
          statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          discarded: false,
        });
      });
      res.on("aborted", () => {
        fail(new Error("Upstream response aborted"));
      });
      res.on("close", () => {
        if (!completed && !settled) {
          fail(new Error("Upstream response closed prematurely"));
        }
      });
      res.on("error", (err) => fail(err));
    });

    req.setTimeout(timeoutMs, () => {
      triggerTimeout(`Upstream socket timeout after ${timeoutMs}ms`);
    });

    req.on("error", (err) => fail(err));

    if (bodyBuf !== undefined) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers?: Record<string, string>
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    ...(headers || {}),
  });
  res.end(body);
}

function writeMcpPayload(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown
): void {
  const accept = String(req.headers.accept || "").toLowerCase();
  const wantsSse =
    accept.includes("text/event-stream") &&
    !accept.includes("application/json") &&
    !accept.includes("*/*");
  if (wantsSse) {
    const sse = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    res.writeHead(statusCode, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.end(sse);
    return;
  }
  writeJson(res, statusCode, payload);
}

function isValidJsonRpcId(id: unknown): id is string | number | null {
  return (
    id === null ||
    typeof id === "string" ||
    (typeof id === "number" && Number.isFinite(id))
  );
}

function isValidJsonRpcParams(
  params: unknown
): params is Record<string, unknown> | undefined {
  return (
    params === undefined ||
    (typeof params === "object" && params !== null && !Array.isArray(params))
  );
}

function extractJsonRpcId(rawStr: string): string | number | null {
  try {
    const parsed = JSON.parse(rawStr);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "id" in parsed &&
      parsed.id !== undefined
    ) {
      const id = (parsed as { id: unknown }).id;
      if (isValidJsonRpcId(id)) {
        return id;
      }
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

function readRawBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<{ oversized: boolean; buf: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        resolve({ oversized: true, buf: Buffer.alloc(0) });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({
        oversized: false,
        buf: Buffer.concat(chunks),
      });
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function handleLocalMcpRequest(
  index: FtsCommandIndex | null,
  mcpTools: McpToolsModule,
  rawStr: string,
  req: IncomingMessage,
  res: ServerResponse
): void {
  let rpc: any;
  try {
    rpc = JSON.parse(rawStr);
  } catch {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    return;
  }

  if (
    !rpc ||
    typeof rpc !== "object" ||
    Array.isArray(rpc) ||
    rpc.jsonrpc !== "2.0" ||
    typeof rpc.method !== "string"
  ) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      id:
        rpc && typeof rpc === "object" && !Array.isArray(rpc) && isValidJsonRpcId(rpc.id)
          ? rpc.id
          : null,
      error: { code: -32600, message: "Invalid Request" },
    });
    return;
  }

  if (rpc.id !== undefined && !isValidJsonRpcId(rpc.id)) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: invalid id" },
    });
    return;
  }

  if (rpc.id === undefined) {
    res.writeHead(202);
    res.end();
    return;
  }

  if (!isValidJsonRpcParams(rpc.params)) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      id: rpc.id,
      error: { code: -32602, message: "Invalid params: expected object" },
    });
    return;
  }

  const id = rpc.id;
  const method = rpc.method as string;
  const params = (rpc.params ?? {}) as Record<string, unknown>;

  if (method === "initialize") {
    const protocolVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
    writeMcpPayload(req, res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "cmd-pallet", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    writeMcpPayload(req, res, 200, { jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeMcpPayload(req, res, 200, {
      jsonrpc: "2.0",
      id,
      result: { tools: mcpTools.MCP_TOOLS },
    });
    return;
  }

  if (method === "tools/call") {
    if (!index) {
      writeMcpPayload(req, res, 503, {
        jsonrpc: "2.0",
        id,
        error: { code: -32001, message: "Local command index unavailable" },
      });
      return;
    }
    if (typeof params.name !== "string" || !params.name) {
      writeMcpPayload(req, res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: tool name must be a non-empty string" },
      });
      return;
    }
    if (
      params.arguments !== undefined &&
      (typeof params.arguments !== "object" ||
        params.arguments === null ||
        Array.isArray(params.arguments))
    ) {
      writeMcpPayload(req, res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: arguments must be an object" },
      });
      return;
    }
    const toolName = params.name;
    const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};
    const outcome = mcpTools.executeMcpTool(index, toolName, toolArgs);
    if (outcome.kind === "unknown_tool") {
      writeMcpPayload(req, res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${outcome.name}` },
      });
      return;
    }
    writeMcpPayload(req, res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: outcome.text }],
        ...(outcome.isError ? { isError: true } : {}),
      },
    });
    return;
  }

  writeMcpPayload(req, res, 200, {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

export async function startGatewayServer(
  config: TwoLevelConfig
): Promise<GatewayServerHandle> {
  const host = config.gateway.host || "127.0.0.1";
  const port = config.gateway.port ?? 8767;
  const cacheDir = expandHomePath(config.local.cacheDir);
  const remoteMcpUrl = normalizeGatewayMcpUrl(config.remote.url);
  const remoteHealthUrl = new URL(
    config.remote.healthPath || "/healthz",
    remoteMcpUrl
  ).toString();

  let activeLevel: "remote" | "local" = config.remote.enabled ? "remote" : "local";
  let consecutiveFailures = 0;
  const isRemoteActive = (): boolean => activeLevel === "remote";
  const isRemoteHealthy = (): boolean => activeLevel === "remote" && consecutiveFailures === 0;
  let remoteSuccessGen = 0;
  let localInitGen = 0;
  const localIndexDbPath = join(cacheDir, "index.db");
  let localRepoDir = join(cacheDir, "repo");
  let localIndex: FtsCommandIndex | null = null;
  let localIndexIno: number | null = null;
  let localIndexMtimeMs: number | null = null;
  let localInitPromise: Promise<FtsCommandIndex | null> | null = null;
  let localReloadPromise: Promise<FtsCommandIndex | null> | null = null;
  let mcpToolsMod: McpToolsModule | null = null;
  let recoveryTimer: NodeJS.Timeout | null = null;
  let probeInFlight = false;
  let lastRemoteMeta: { sha: string; commandCount: number } = {
    sha: "",
    commandCount: 0,
  };
  let closed = false;
  let httpAgent: HttpAgent | undefined;
  let httpsAgent: HttpsAgent | undefined;
  const getHttpAgent = (): HttpAgent => {
    if (!httpAgent) httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16 });
    return httpAgent;
  };
  const getHttpsAgent = (): HttpsAgent => {
    if (!httpsAgent) httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16 });
    return httpsAgent;
  };

  const stopRecoveryProbe = (): void => {
    if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = null;
    }
  };

  const resetRemoteHealthy = (): void => {
    consecutiveFailures = 0;
    remoteSuccessGen += 1;
    if (localIndex) {
      localIndex.close();
      localIndex = null;
    }
    localIndexIno = null;
    localIndexMtimeMs = null;
  };

  const closeLocalIndex = async (): Promise<void> => {
    if (localInitPromise) {
      try {
        await localInitPromise;
      } catch {
        // ignore
      }
    }
    if (localReloadPromise) {
      try {
        await localReloadPromise;
      } catch {
        // ignore
      }
    }
    if (localIndex) {
      localIndex.close();
      localIndex = null;
    }
    localIndexIno = null;
    localIndexMtimeMs = null;
  };

  const ensureLocalIndex = async (): Promise<FtsCommandIndex | null> => {
    if (!config.local.enabled) return null;
    if (localIndex) {
      let currentStat: { ino: number; mtimeMs: number };
      try {
        currentStat = statSync(localIndexDbPath);
      } catch {
        return localIndex;
      }
      if (
        localIndexIno !== null &&
        localIndexMtimeMs !== null &&
        currentStat.ino === localIndexIno &&
        currentStat.mtimeMs === localIndexMtimeMs
      ) {
        return localIndex;
      }
      if (!localReloadPromise) {
        const startGen = remoteSuccessGen;
        localReloadPromise = (async () => {
          try {
            const { FtsCommandIndex } = await import("./fts-index.ts");
            if (!mcpToolsMod) {
              mcpToolsMod = await import("./mcp-tools.ts");
            }
            if (
              closed ||
              remoteSuccessGen !== startGen ||
              (activeLevel === "remote" && consecutiveFailures === 0) ||
              !localIndex
            ) {
              return localIndex;
            }
            const statBeforeOpen = statSync(localIndexDbPath);
            const nextIndex = FtsCommandIndex.open(localIndexDbPath, localRepoDir);
            if (
              closed ||
              remoteSuccessGen !== startGen ||
              (activeLevel === "remote" && consecutiveFailures === 0) ||
              !localIndex
            ) {
              nextIndex.close();
              return localIndex;
            }
            const prev = localIndex;
            localIndex = nextIndex;
            localIndexIno = statBeforeOpen.ino;
            localIndexMtimeMs = statBeforeOpen.mtimeMs;
            prev.close();
            return nextIndex;
          } catch (err) {
            console.error(
              `[cmd-pallet-gateway] failed to hot-reload ${localIndexDbPath}:`,
              err instanceof Error ? err.message : String(err)
            );
            return localIndex;
          }
        })().finally(() => {
          localReloadPromise = null;
        });
      }
      return localReloadPromise;
    }

    if (localInitPromise) {
      const res = await localInitPromise;
      if (res || closed || (activeLevel === "remote" && consecutiveFailures === 0)) {
        return res;
      }
      if (localInitGen === remoteSuccessGen) {
        return null;
      }
    }

    if (!localInitPromise) {
      const startGen = remoteSuccessGen;
      localInitGen = startGen;
      localInitPromise = (async () => {
        const repoDir = join(cacheDir, "repo");
        const { runOutOfBandIndexWorker } = await import("./index-worker-client.ts");
        const { FtsCommandIndex } = await import("./fts-index.ts");
        if (!mcpToolsMod) {
          mcpToolsMod = await import("./mcp-tools.ts");
        }
        try {
          const syncRes = await runOutOfBandIndexWorker({
            repoUrl: config.local.repoUrl,
            branch: config.local.branch || "main",
            cacheDir,
            sparsePaths: config.local.sparsePaths,
          });
          const statBeforeOpen = statSync(localIndexDbPath);
          const opened = FtsCommandIndex.open(localIndexDbPath, syncRes.repoDir);
          if (
            closed ||
            remoteSuccessGen !== startGen ||
            (activeLevel === "remote" && consecutiveFailures === 0)
          ) {
            opened.close();
            return null;
          }
          localRepoDir = syncRes.repoDir;
          localIndex = opened;
          localIndexIno = statBeforeOpen.ino;
          localIndexMtimeMs = statBeforeOpen.mtimeMs;
          return opened;
        } catch {
          if (existsSync(localIndexDbPath)) {
            try {
              const statBeforeOpen = statSync(localIndexDbPath);
              const opened = FtsCommandIndex.open(localIndexDbPath, repoDir);
              if (
                closed ||
                remoteSuccessGen !== startGen ||
                (activeLevel === "remote" && consecutiveFailures === 0)
              ) {
                opened.close();
                return null;
              }
              localRepoDir = repoDir;
              localIndex = opened;
              localIndexIno = statBeforeOpen.ino;
              localIndexMtimeMs = statBeforeOpen.mtimeMs;
              return opened;
            } catch {
              return null;
            }
          }
          return null;
        }
      })().finally(() => {
        localInitPromise = null;
      });
    }
    return localInitPromise;
  };

  const probeRemoteHealth = async (): Promise<{
    ok: boolean;
    sha?: string;
    commandCount?: number;
  }> => {
    try {
      const upstream = await requestUpstream({
        method: "GET",
        url: remoteHealthUrl,
        headers: { accept: "application/json" },
        timeoutMs: config.remote.timeoutMs,
        httpAgent: getHttpAgent(),
        httpsAgent: getHttpsAgent(),
        shouldDiscard: (status) => status < 200 || status >= 300,
      });
      if (upstream.kind !== "buffered" || upstream.discarded) {
        return { ok: false };
      }
      try {
        const json = JSON.parse(upstream.body.toString("utf-8")) as {
          sha?: string;
          commandCount?: number;
        };
        return {
          ok: true,
          sha: typeof json.sha === "string" ? json.sha : undefined,
          commandCount: typeof json.commandCount === "number" ? json.commandCount : undefined,
        };
      } catch {
        return { ok: true };
      }
    } catch {
      return { ok: false };
    }
  };

  const startRecoveryProbe = (): void => {
    if (!config.remote.enabled || recoveryTimer || closed) return;
    const interval = Math.max(50, config.remote.recoveryProbeIntervalMs || 15000);
    recoveryTimer = setInterval(() => {
      if (probeInFlight) return;
      if (closed || activeLevel === "remote") {
        stopRecoveryProbe();
        return;
      }
      probeInFlight = true;
      void (async () => {
        try {
          const probe = await probeRemoteHealth();
          if (probe.ok && !closed) {
            activeLevel = "remote";
            if (probe.sha !== undefined) lastRemoteMeta.sha = probe.sha;
            if (probe.commandCount !== undefined) lastRemoteMeta.commandCount = probe.commandCount;
            stopRecoveryProbe();
            resetRemoteHealthy();
            await closeLocalIndex();
          }
        } finally {
          probeInFlight = false;
        }
      })();
    }, interval);
    recoveryTimer.unref();
  };

  const tripToLocal = async (): Promise<FtsCommandIndex | null> => {
    activeLevel = "local";
    startRecoveryProbe();
    return ensureLocalIndex();
  };

  const recordRemoteFailure = async (): Promise<{
    tripped: boolean;
    index: FtsCommandIndex | null;
  }> => {
    consecutiveFailures += 1;
    const threshold = Math.max(1, config.remote.failureThreshold || 2);
    if (consecutiveFailures >= threshold) {
      const idx = await tripToLocal();
      return { tripped: true, index: idx };
    }
    return { tripped: false, index: null };
  };

  const handler = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/healthz") {
      const rssBytes = process.memoryUsage().rss;
      if (activeLevel === "remote") {
        const probe = await probeRemoteHealth();
        if (probe.ok) {
          resetRemoteHealthy();
          if (probe.sha !== undefined) lastRemoteMeta.sha = probe.sha;
          if (probe.commandCount !== undefined) lastRemoteMeta.commandCount = probe.commandCount;
          const status: HealthStatus = {
            status: "ok",
            mode: "gateway",
            activeLevel: "remote",
            sha: lastRemoteMeta.sha,
            commandCount: lastRemoteMeta.commandCount,
            rssBytes,
          };
          writeJson(res, 200, status);
          return;
        }
        const fail = await recordRemoteFailure();
        if (fail.tripped) {
          if (fail.index) {
            writeJson(res, 200, {
              status: "ok",
              mode: "gateway",
              activeLevel: "local",
              sha: fail.index.sha(),
              commandCount: fail.index.metaCount(),
              rssBytes,
            } satisfies HealthStatus);
            return;
          }
          writeJson(res, 503, {
            status: "unavailable",
            mode: "gateway",
            activeLevel: "local",
            sha: "",
            commandCount: 0,
            rssBytes,
          } satisfies HealthStatus);
          return;
        }
        writeJson(res, 200, {
          status: "degraded",
          mode: "gateway",
          activeLevel: "remote",
          sha: lastRemoteMeta.sha,
          commandCount: lastRemoteMeta.commandCount,
          rssBytes,
        } satisfies HealthStatus);
        return;
      }

      const idx = await ensureLocalIndex();
      if (!idx) {
        if (!closed && isRemoteActive()) {
          const probe = await probeRemoteHealth();
          if (probe.ok) {
            if (probe.sha !== undefined) lastRemoteMeta.sha = probe.sha;
            if (probe.commandCount !== undefined) lastRemoteMeta.commandCount = probe.commandCount;
            writeJson(res, 200, {
              status: "ok",
              mode: "gateway",
              activeLevel: "remote",
              sha: lastRemoteMeta.sha,
              commandCount: lastRemoteMeta.commandCount,
              rssBytes,
            } satisfies HealthStatus);
            return;
          }
        }
        writeJson(res, 503, {
          status: "unavailable",
          mode: "gateway",
          activeLevel: "local",
          sha: "",
          commandCount: 0,
          rssBytes,
        } satisfies HealthStatus);
        return;
      }
      writeJson(res, 200, {
        status: "ok",
        mode: "gateway",
        activeLevel: "local",
        sha: idx.sha(),
        commandCount: idx.metaCount(),
        rssBytes,
      } satisfies HealthStatus);
      return;
    }

    if (urlPath !== "/mcp") {
      writeJson(res, 404, { error: "Not found" });
      return;
    }

    if (req.method !== "POST") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { allow: "POST" });
      return;
    }

    let bodyData: { oversized: boolean; buf: Buffer };
    try {
      bodyData = await readRawBody(req, MAX_MCP_BODY_BYTES);
    } catch {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Request stream error" },
      });
      return;
    }

    if (bodyData.oversized) {
      res.once("finish", () => {
        if (!req.destroyed) req.destroy();
      });
      writeJson(
        res,
        413,
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Payload Too Large (max 1 MiB)" },
        },
        { connection: "close" }
      );
      return;
    }

    const rawStr = bodyData.buf.toString("utf-8");

    const tryRemoteForward = async (): Promise<boolean> => {
      try {
        const upstream = await requestUpstream({
          method: "POST",
          url: remoteMcpUrl,
          headers: {
            "content-type": String(req.headers["content-type"] || "application/json"),
            accept: String(req.headers.accept || "application/json, text/event-stream"),
          },
          body: bodyData.buf,
          timeoutMs: config.remote.timeoutMs,
          httpAgent: getHttpAgent(),
          httpsAgent: getHttpsAgent(),
          shouldDiscard: (status) => status === 202 || status === 404 || status >= 500,
          onResponseStream: (statusCode, headers, upstreamRes, upstreamReq) => {
            if (statusCode >= 500 || statusCode === 404 || statusCode === 202) return false;
            const ct = getHeaderFirst(headers, "content-type") || "";
            if (!ct.toLowerCase().includes("text/event-stream")) return false;

            resetRemoteHealthy();
            res.writeHead(statusCode, {
              "content-type": ct,
              "cache-control": getHeaderFirst(headers, "cache-control") || "no-cache",
            });

            const onClientClose = (): void => {
              if (!res.writableEnded) {
                if (!upstreamRes.destroyed) upstreamRes.destroy();
                if (!upstreamReq.destroyed) upstreamReq.destroy();
              }
            };
            res.once("close", onClientClose);
            upstreamRes.on("error", () => {
              res.off("close", onClientClose);
              if (!res.destroyed) res.destroy();
            });
            upstreamRes.once("close", () => {
              res.off("close", onClientClose);
              if (!upstreamRes.complete && !res.writableEnded && !res.destroyed) {
                res.destroy();
              }
            });
            upstreamRes.once("end", () => {
              res.off("close", onClientClose);
            });
            upstreamRes.pipe(res);
            return true;
          },
        });

        if (upstream.kind === "streamed") {
          return true;
        }
        if (upstream.statusCode === 202) {
          resetRemoteHealthy();
          res.writeHead(202);
          res.end();
          return true;
        }
        if (upstream.statusCode < 500 && upstream.statusCode !== 404) {
          resetRemoteHealthy();
          const ct =
            getHeaderFirst(upstream.headers, "content-type") ||
            "application/json; charset=utf-8";
          res.writeHead(upstream.statusCode, {
            "content-type": ct,
            "content-length": String(upstream.body.length),
          });
          res.end(upstream.body);
          return true;
        }
      } catch {
        if (res.headersSent) {
          return true;
        }
      }
      return res.headersSent;
    };

    if (activeLevel === "remote") {
      if (await tryRemoteForward()) {
        return;
      }

      let fail = await recordRemoteFailure();
      let fallbackIdx = fail.tripped
        ? fail.index
        : config.local.enabled
          ? await ensureLocalIndex()
          : null;

      if (!fallbackIdx && !closed && activeLevel === "remote" && consecutiveFailures === 0) {
        if (await tryRemoteForward()) {
          return;
        }
        fail = await recordRemoteFailure();
        fallbackIdx = fail.tripped
          ? fail.index
          : config.local.enabled
            ? await ensureLocalIndex()
            : null;
      }

      if (fallbackIdx) {
        const tools = mcpToolsMod ?? (mcpToolsMod = await import("./mcp-tools.ts"));
        handleLocalMcpRequest(fallbackIdx, tools, rawStr, req, res);
        return;
      }

      writeJson(res, 503, {
        jsonrpc: "2.0",
        id: extractJsonRpcId(rawStr),
        error: {
          code: -32001,
          message: fail.tripped
            ? "Remote unreachable and local fallback unavailable"
            : "Remote upstream failure",
        },
      });
      return;
    }

    let idx = await ensureLocalIndex();
    if (!idx && !closed && isRemoteHealthy()) {
      if (await tryRemoteForward()) {
        return;
      }
      const fail = await recordRemoteFailure();
      idx = fail.tripped
        ? fail.index
        : config.local.enabled
          ? await ensureLocalIndex()
          : null;
    }
    if (!idx) {
      writeJson(res, 503, {
        jsonrpc: "2.0",
        id: extractJsonRpcId(rawStr),
        error: { code: -32001, message: "Local fallback index unavailable" },
      });
      return;
    }
    const tools = mcpToolsMod ?? (mcpToolsMod = await import("./mcp-tools.ts"));
    handleLocalMcpRequest(idx, tools, rawStr, req, res);
  };

  const server = createServer((req, res) => {
    handler(req, res).catch((err) => {
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: err instanceof Error ? err.message : "Internal error" },
        });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListen);
    server.listen(port, host);
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to resolve gateway listening address");
  }
  const boundHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  const url = `http://${boundHost}:${addr.port}`;

  const close = async (): Promise<void> => {
    closed = true;
    stopRecoveryProbe();
    httpAgent?.destroy();
    httpsAgent?.destroy();
    const closePromise = new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    server.closeIdleConnections?.();
    await closePromise;
    await closeLocalIndex();
  };

  return { server, url, close };
}
