/**
 * cmd-pallet — thin stdio JSON-RPC bridge forwarding to 2-level HTTP gateway
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { loadTwoLevelConfig, normalizeGatewayMcpUrl } from "./config.ts";

export interface StdioBridgeOptions {
  gatewayUrl?: string;
  stdin?: Readable;
  stdout?: Writable;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

const RETRY_DELAYS_MS = [50, 100];

function parseSseDataLines(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload) out.push(payload);
    }
  }
  return out;
}

function isJsonRpcObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val) && "jsonrpc" in val);
}

function hasTransientCode(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errors?: unknown[] };
  if (
    e.code === "ECONNREFUSED" ||
    e.code === "ECONNRESET" ||
    e.code === "EPIPE"
  ) {
    return true;
  }
  if (Array.isArray(e.errors)) {
    return e.errors.some((inner) => hasTransientCode(inner));
  }
  return false;
}

function isTransientConnectError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (hasTransientCode(err)) return true;
  const cause = (err as { cause?: unknown }).cause;
  return hasTransientCode(cause);
}

async function fetchWithTransientRetry(
  gatewayUrl: string,
  body: string,
  timeoutMs: number
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(gatewayUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body,
        signal: ctrl.signal,
      });
    } catch (err) {
      if (attempt < RETRY_DELAYS_MS.length && isTransientConnectError(err)) {
        await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function runStdioBridge(opts?: StdioBridgeOptions): Promise<void> {
  const env = opts?.env ?? process.env;
  const cfg = loadTwoLevelConfig(env);
  const gatewayUrl = normalizeGatewayMcpUrl(
    opts?.gatewayUrl ||
      env.CMD_PALLET_GATEWAY_URL ||
      `http://${cfg.gateway.host}:${cfg.gateway.port}/mcp`
  );
  const stdin = opts?.stdin ?? process.stdin;
  const stdout = opts?.stdout ?? process.stdout;
  const timeoutMs = opts?.timeoutMs ?? 15_000;

  const writeError = (id: unknown, message: string): void => {
    if (id !== undefined) {
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message,
          },
        }) + "\n"
      );
    }
  };

  const rl = createInterface({
    input: stdin,
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let parsedId: unknown = undefined;
    try {
      const parsed = JSON.parse(trimmed) as { id?: unknown };
      parsedId = parsed?.id;
    } catch {
      // let gateway return -32700
    }

    try {
      const res = await fetchWithTransientRetry(gatewayUrl, trimmed, timeoutMs);

      if (res.status === 202) {
        continue;
      }

      const text = (await res.text()).trim();
      const contentType = (res.headers.get("content-type") || "").toLowerCase();

      if (contentType.includes("text/event-stream")) {
        if (!res.ok) {
          writeError(
            parsedId,
            text ? `HTTP ${res.status}: ${text.slice(0, 200)}` : `HTTP ${res.status}`
          );
          continue;
        }
        const validMsgs: string[] = [];
        for (const msg of parseSseDataLines(text)) {
          try {
            const parsedMsg = JSON.parse(msg);
            if (isJsonRpcObject(parsedMsg)) {
              validMsgs.push(msg);
            }
          } catch {
            // skip malformed SSE event
          }
        }
        if (validMsgs.length > 0) {
          for (const msg of validMsgs) {
            stdout.write(msg + "\n");
          }
        } else {
          writeError(parsedId, "Empty or invalid SSE response from gateway");
        }
        continue;
      }

      if (!text) {
        writeError(
          parsedId,
          res.ok ? "Empty response from gateway" : `HTTP ${res.status}: empty response`
        );
        continue;
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(text);
      } catch {
        writeError(
          parsedId,
          res.ok
            ? "Invalid JSON response from gateway"
            : `HTTP ${res.status}: ${text.slice(0, 200)}`
        );
        continue;
      }

      if (!isJsonRpcObject(parsedBody)) {
        writeError(
          parsedId,
          res.ok
            ? "Invalid JSON-RPC response from gateway"
            : `HTTP ${res.status}: ${text.slice(0, 200)}`
        );
        continue;
      }

      if (!res.ok && !("error" in parsedBody)) {
        writeError(parsedId, `HTTP ${res.status}: invalid JSON-RPC error response`);
        continue;
      }

      stdout.write(text + "\n");
    } catch (err) {
      writeError(
        parsedId,
        err instanceof Error ? err.message : "Gateway request failed"
      );
    }
  }
}
