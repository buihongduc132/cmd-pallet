/**
 * cmd-pallet — 2-level local failover HTTP gateway (remote + lazy local FTS5)
 */

import { existsSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { expandHomePath, type TwoLevelConfig } from "./config.ts";
import type { FtsCommandIndex } from "./fts-index.ts";
import type { HealthStatus } from "./mcp-http.ts";

const MAX_MCP_BODY_BYTES = 1048576; // 1 MiB

export interface GatewayServerHandle {
  server: Server;
  url: string;
  close: () => Promise<void>;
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
  const accept = String(req.headers.accept || "");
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
      if (typeof id === "string" || typeof id === "number" || id === null) {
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

async function handleLocalMcpRequest(
  index: FtsCommandIndex | null,
  rawStr: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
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
      id: rpc?.id ?? null,
      error: { code: -32600, message: "Invalid Request" },
    });
    return;
  }

  if (rpc.id === undefined) {
    res.writeHead(202);
    res.end();
    return;
  }

  const id = rpc.id;
  const method = rpc.method as string;
  const params = (rpc.params && typeof rpc.params === "object" ? rpc.params : {}) as Record<
    string,
    unknown
  >;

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
    const { MCP_TOOLS } = await import("./mcp-tools.ts");
    writeMcpPayload(req, res, 200, {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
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
    const { executeMcpTool } = await import("./mcp-tools.ts");
    const toolName = String(params.name || "");
    const toolArgs =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    const outcome = executeMcpTool(index, toolName, toolArgs);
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
  const remoteHealthUrl = new URL(
    config.remote.healthPath || "/healthz",
    config.remote.url
  ).toString();

  let activeLevel: "remote" | "local" = config.remote.enabled ? "remote" : "local";
  let consecutiveFailures = 0;
  let remoteSuccessGen = 0;
  let localInitGen = 0;
  let localIndex: FtsCommandIndex | null = null;
  let localInitPromise: Promise<FtsCommandIndex | null> | null = null;
  let recoveryTimer: NodeJS.Timeout | null = null;
  let lastRemoteMeta: { sha: string; commandCount: number } = {
    sha: "",
    commandCount: 0,
  };
  let closed = false;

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
  };

  const closeLocalIndex = async (): Promise<void> => {
    if (localInitPromise) {
      try {
        await localInitPromise;
      } catch {
        // ignore
      }
    }
    if (localIndex) {
      localIndex.close();
      localIndex = null;
    }
  };

  const ensureLocalIndex = async (): Promise<FtsCommandIndex | null> => {
    if (!config.local.enabled) return null;
    if (localIndex) return localIndex;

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
        const indexDbPath = join(cacheDir, "index.db");
        const repoDir = join(cacheDir, "repo");
        const { runOutOfBandIndexWorker } = await import("./index-worker-client.ts");
        const { FtsCommandIndex } = await import("./fts-index.ts");
        try {
          const syncRes = await runOutOfBandIndexWorker({
            repoUrl: config.local.repoUrl,
            branch: config.local.branch || "main",
            cacheDir,
            sparsePaths: config.local.sparsePaths,
          });
          const opened = FtsCommandIndex.open(indexDbPath, syncRes.repoDir);
          if (
            closed ||
            remoteSuccessGen !== startGen ||
            (activeLevel === "remote" && consecutiveFailures === 0)
          ) {
            opened.close();
            return null;
          }
          localIndex = opened;
          return opened;
        } catch {
          if (existsSync(indexDbPath)) {
            try {
              const opened = FtsCommandIndex.open(indexDbPath, repoDir);
              if (
                closed ||
                remoteSuccessGen !== startGen ||
                (activeLevel === "remote" && consecutiveFailures === 0)
              ) {
                opened.close();
                return null;
              }
              localIndex = opened;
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
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.remote.timeoutMs);
    try {
      const res = await fetch(remoteHealthUrl, {
        method: "GET",
        signal: ctrl.signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false };
      }
      try {
        const json = (await res.json()) as { sha?: string; commandCount?: number };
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
    } finally {
      clearTimeout(timer);
    }
  };

  const startRecoveryProbe = (): void => {
    if (!config.remote.enabled || recoveryTimer || closed) return;
    const interval = Math.max(50, config.remote.recoveryProbeIntervalMs || 15000);
    recoveryTimer = setInterval(async () => {
      if (closed || activeLevel === "remote") {
        stopRecoveryProbe();
        return;
      }
      const probe = await probeRemoteHealth();
      if (probe.ok && !closed) {
        activeLevel = "remote";
        if (probe.sha !== undefined) lastRemoteMeta.sha = probe.sha;
        if (probe.commandCount !== undefined) lastRemoteMeta.commandCount = probe.commandCount;
        stopRecoveryProbe();
        resetRemoteHealthy();
        await closeLocalIndex();
      }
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

    if (activeLevel === "remote") {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), config.remote.timeoutMs);
      let upstreamRes: Response | null = null;
      let upstreamErr = false;

      try {
        upstreamRes = await fetch(config.remote.url, {
          method: "POST",
          headers: {
            "content-type": String(req.headers["content-type"] || "application/json"),
            accept: String(req.headers.accept || "application/json, text/event-stream"),
          },
          body: rawStr,
          signal: ctrl.signal,
        });
      } catch {
        upstreamErr = true;
      } finally {
        clearTimeout(timer);
      }

      if (!upstreamErr && upstreamRes) {
        if (upstreamRes.status === 202) {
          await upstreamRes.body?.cancel().catch(() => {});
          resetRemoteHealthy();
          res.writeHead(202);
          res.end();
          return;
        }
        if (upstreamRes.status < 500) {
          resetRemoteHealthy();
          const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
          const ct = upstreamRes.headers.get("content-type") || "application/json; charset=utf-8";
          res.writeHead(upstreamRes.status, {
            "content-type": ct,
            "content-length": String(respBuf.length),
          });
          res.end(respBuf);
          return;
        }
        await upstreamRes.body?.cancel().catch(() => {});
      }

      const fail = await recordRemoteFailure();
      const fallbackIdx = fail.tripped
        ? fail.index
        : config.local.enabled
          ? await ensureLocalIndex()
          : null;
      if (fallbackIdx) {
        await handleLocalMcpRequest(fallbackIdx, rawStr, req, res);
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

    const idx = await ensureLocalIndex();
    if (!idx) {
      writeJson(res, 503, {
        jsonrpc: "2.0",
        id: extractJsonRpcId(rawStr),
        error: { code: -32001, message: "Local fallback index unavailable" },
      });
      return;
    }
    await handleLocalMcpRequest(idx, rawStr, req, res);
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
    const closePromise = new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    server.closeIdleConnections?.();
    await closePromise;
    await closeLocalIndex();
  };

  return { server, url, close };
}
