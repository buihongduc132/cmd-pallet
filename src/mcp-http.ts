/**
 * cmd-pallet — Streamable HTTP MCP server (/mcp + /healthz)
 */

import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildFtsIndex, FtsCommandIndex } from "./fts-index.ts";
import { loadCommandsFromSparseDir, syncFromRemote } from "./git-sync.ts";
import { executeMcpTool, MCP_TOOLS } from "./mcp-tools.ts";
import type { GitSyncResult } from "./types.ts";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

export const MAX_MCP_BODY_BYTES = 1048576; // 1 MiB

export interface HealthStatus {
  status: "ok" | "degraded" | "unavailable";
  mode: "remote" | "gateway";
  activeLevel: "remote" | "local";
  sha: string;
  commandCount: number;
  rssBytes: number;
  stale?: boolean;
  error?: string;
}

export interface McpHandlerOptions {
  mode: "remote" | "gateway";
  getActiveLevel: () => "remote" | "local";
  getStatus: () => HealthStatus;
}

export interface RemoteServerOptions {
  host?: string;
  port?: number;
  repoUrl: string;
  branch?: string;
  cacheDir: string;
  sparsePaths?: string[];
  syncIntervalSeconds?: number;
  syncTimeoutMs?: number;
  outOfBandIndex?: boolean;
}

export interface RemoteServerHandle {
  server: Server;
  url: string;
  close: () => Promise<void>;
  triggerSync: () => Promise<void>;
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

function writeMcpResponse(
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

function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<{ oversized: boolean; raw: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let oversized = false;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });

    req.on("end", () => {
      if (oversized) {
        resolve({ oversized: true, raw: "" });
      } else {
        resolve({ oversized: false, raw: Buffer.concat(chunks).toString("utf-8") });
      }
    });

    req.on("error", (err) => reject(err));
  });
}

export function createMcpHandler(
  getIndex: () => FtsCommandIndex | null,
  opts: McpHandlerOptions
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/healthz") {
      const status = opts.getStatus();
      const httpStatus = status.status === "unavailable" ? 503 : 200;
      writeJson(res, httpStatus, status);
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

    let bodyResult: { oversized: boolean; raw: string };
    try {
      bodyResult = await readBoundedBody(req, MAX_MCP_BODY_BYTES);
    } catch {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Request stream error" },
      });
      return;
    }

    if (bodyResult.oversized) {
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

    let rpc: any;
    try {
      rpc = JSON.parse(bodyResult.raw);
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

    // JSON-RPC notification (no id) -> 202 Accepted, empty body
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
      writeMcpResponse(req, res, 200, {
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
      writeMcpResponse(req, res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      writeMcpResponse(req, res, 200, {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      });
      return;
    }

    if (method === "tools/call") {
      const index = getIndex();
      if (!index) {
        writeMcpResponse(req, res, 503, {
          jsonrpc: "2.0",
          id,
          error: { code: -32001, message: "Command index unavailable" },
        });
        return;
      }

      const toolName = String(params.name || "");
      const toolArgs =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      const outcome = executeMcpTool(index, toolName, toolArgs);

      if (outcome.kind === "unknown_tool") {
        writeMcpResponse(req, res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${outcome.name}` },
        });
        return;
      }

      writeMcpResponse(req, res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: outcome.text }],
        },
      });
      return;
    }

    writeMcpResponse(req, res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  };
}

export async function startRemoteHttpServer(
  opts: RemoteServerOptions
): Promise<RemoteServerHandle> {
  const host = opts.host || "127.0.0.1";
  const port = opts.port ?? 8766;
  let currentIndex: FtsCommandIndex | null = null;
  let syncInFlight: Promise<void> | null = null;
  let lastStale = false;
  let lastError: string | undefined;

  const runOutOfBandWorker = async (): Promise<GitSyncResult> => {
    const distWorker = resolve(__dirname, "../dist/index-worker.js");
    const srcWorker = resolve(__dirname, "../src/index-worker.ts");
    const useDist =
      existsSync(distWorker) &&
      (!existsSync(srcWorker) ||
        statSync(distWorker).mtimeMs >= statSync(srcWorker).mtimeMs);
    const payload = JSON.stringify({
      repoUrl: opts.repoUrl,
      branch: opts.branch || "main",
      cacheDir: opts.cacheDir,
      sparsePaths: opts.sparsePaths,
      timeoutMs: opts.syncTimeoutMs,
    });
    const nodeArgs = useDist
      ? [distWorker, payload]
      : [
          "--experimental-strip-types",
          "--no-warnings=ExperimentalWarning",
          srcWorker,
          payload,
        ];
    const { stdout } = await execFileAsync(process.execPath, nodeArgs, {
      timeout: (opts.syncTimeoutMs ?? 30_000) + 15_000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return JSON.parse(stdout.trim()) as GitSyncResult;
  };

  const runSync = async (): Promise<void> => {
    if (opts.outOfBandIndex) {
      const syncRes = await runOutOfBandWorker();
      lastStale = syncRes.stale;
      lastError = syncRes.error;
      const indexDbPath = join(opts.cacheDir, "index.db");
      const needsOpen =
        !currentIndex ||
        syncRes.changed ||
        currentIndex.sha() !== syncRes.sha;
      if (!needsOpen) return;
      const nextIndex = FtsCommandIndex.open(indexDbPath, syncRes.repoDir);
      const oldIndex = currentIndex;
      currentIndex = nextIndex;
      if (oldIndex) oldIndex.close();
      return;
    }

    const syncRes = await syncFromRemote({
      repoUrl: opts.repoUrl,
      branch: opts.branch || "main",
      cacheDir: opts.cacheDir,
      sparsePaths: opts.sparsePaths,
      timeoutMs: opts.syncTimeoutMs,
    });
    lastStale = syncRes.stale;
    lastError = syncRes.error;

    const indexDbPath = join(opts.cacheDir, "index.db");
    const needsRebuild =
      !currentIndex ||
      syncRes.changed ||
      !existsSync(indexDbPath) ||
      currentIndex.sha() !== syncRes.sha;

    if (!needsRebuild) return;

    if (!syncRes.changed && existsSync(indexDbPath) && !currentIndex) {
      const opened = FtsCommandIndex.open(indexDbPath, syncRes.repoDir);
      if (opened.sha() === syncRes.sha) {
        currentIndex = opened;
        return;
      }
      opened.close();
    }

    const commands = loadCommandsFromSparseDir(syncRes.repoDir, syncRes.sha);
    const builtPath = buildFtsIndex({
      repoDir: syncRes.repoDir,
      cacheDir: opts.cacheDir,
      sha: syncRes.sha,
      commands,
    });

    const nextIndex = FtsCommandIndex.open(builtPath, syncRes.repoDir);
    const oldIndex = currentIndex;
    currentIndex = nextIndex;
    if (oldIndex) {
      oldIndex.close();
    }
  };

  const triggerSync = (): Promise<void> => {
    if (!syncInFlight) {
      syncInFlight = runSync().finally(() => {
        syncInFlight = null;
      });
    }
    return syncInFlight;
  };

  await triggerSync();

  const handler = createMcpHandler(() => currentIndex, {
    mode: "remote",
    getActiveLevel: () => "remote",
    getStatus: () => {
      const rssBytes = process.memoryUsage().rss;
      if (!currentIndex) {
        return {
          status: "unavailable",
          mode: "remote",
          activeLevel: "remote",
          sha: "",
          commandCount: 0,
          rssBytes,
          stale: lastStale,
          error: lastError,
        };
      }
      return {
        status: lastStale ? "degraded" : "ok",
        mode: "remote",
        activeLevel: "remote",
        sha: currentIndex.sha(),
        commandCount: currentIndex.metaCount(),
        rssBytes,
        ...(lastStale ? { stale: true, error: lastError } : {}),
      };
    },
  });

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
    throw new Error("Failed to resolve listening address");
  }
  const actualPort = addr.port;
  const boundHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  const url = `http://${boundHost}:${actualPort}`;

  const intervalSec = opts.syncIntervalSeconds ?? 180;
  let timer: NodeJS.Timeout | null = null;
  if (intervalSec > 0) {
    timer = setInterval(() => {
      triggerSync().catch(() => {
        // retain stale index on transient sync failure
      });
    }, intervalSec * 1000);
    timer.unref();
  }

  const close = async (): Promise<void> => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (syncInFlight) {
      try {
        await syncInFlight;
      } catch {
        // ignore pending sync error during shutdown
      }
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    if (currentIndex) {
      currentIndex.close();
      currentIndex = null;
    }
  };

  return { server, url, close, triggerSync };
}
