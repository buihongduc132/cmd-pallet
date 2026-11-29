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

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(gatewayUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: trimmed,
        signal: ctrl.signal,
      });

      if (res.status === 202) {
        continue;
      }

      const text = (await res.text()).trim();
      if (!text) continue;

      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("text/event-stream")) {
        for (const msg of parseSseDataLines(text)) {
          stdout.write(msg + "\n");
        }
      } else {
        stdout.write(text + "\n");
      }
    } catch (err) {
      if (parsedId !== undefined) {
        stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsedId,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : "Gateway request failed",
            },
          }) + "\n"
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
