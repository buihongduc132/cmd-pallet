import { describe, it, expect } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  DEFAULT_TWO_LEVEL_CONFIG,
  loadTwoLevelConfig,
  normalizeGatewayMcpUrl,
} from "../src/config.ts";
import { buildFtsIndex } from "../src/fts-index.ts";
import { startGatewayServer } from "../src/gateway.ts";
import { runStdioBridge } from "../src/stdio-bridge.ts";
import { startRemoteHttpServer } from "../src/mcp-http.ts";
import { withTempDir } from "./helpers.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createRemoteRepo(baseDir: string): { bareDir: string } {
  const bareDir = join(baseDir, "remote.git");
  const workDir = join(baseDir, "work");
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  git(bareDir, ["init", "--bare", "--initial-branch=main"]);
  git(workDir, ["init", "--initial-branch=main"]);
  git(workDir, ["remote", "add", "origin", bareDir]);
  mkdirSync(join(workDir, "cmds/pi"), { recursive: true });

  writeFileSync(
    join(workDir, "cmds/pi/spb-plan.md"),
    "---\ndescription: Superpower plan workflow\nargument-hint: \"<design>\"\n---\n\nPlan body for $ARGUMENTS.\n",
    "utf-8"
  );

  git(workDir, ["add", "-A"]);
  git(workDir, ["commit", "--no-verify", "-m", "init"]);
  git(workDir, ["push", "-u", "origin", "main"]);
  return { bareDir };
}

describe("2-Level Config, Failover Gateway & Stdio Bridge", () => {
  it("config_defaults_and_env_overrides", async () => {
    await withTempDir((dir) => {
      const cfg = loadTwoLevelConfig({
        CMD_PALLET_CONFIG: join(dir, "missing-config.json"),
      });
      expect(cfg.version).toBe(1);
      expect(cfg.remote.url).toBe("http://cmd-pallet.service.consul:8766/mcp");
      expect(cfg.remote.timeoutMs).toBe(1200);
      expect(cfg.gateway.port).toBe(8767);
      expect(cfg.local.sparsePaths).toEqual(["cmds/pi", "cmd-family", "cmds/opencode/ospx"]);

      const customPath = join(dir, "config.json");
      writeFileSync(
        customPath,
        JSON.stringify({
          remote: { timeoutMs: 800 },
          gateway: { port: 9999 },
        }),
        "utf-8"
      );
      const overridden = loadTwoLevelConfig({
        CMD_PALLET_CONFIG: customPath,
        CMD_PALLET_REMOTE_URL: "http://127.0.0.1:18766/mcp",
        CMD_PALLET_GATEWAY_PORT: "18767",
        CMD_PALLET_CACHE_DIR: join(dir, "custom-cache"),
      });
      expect(overridden.remote.url).toBe("http://127.0.0.1:18766/mcp");
      expect(overridden.remote.timeoutMs).toBe(800);
      expect(overridden.gateway.port).toBe(18767);
      expect(overridden.local.cacheDir).toBe(join(dir, "custom-cache"));
      expect(DEFAULT_TWO_LEVEL_CONFIG.gateway.port).toBe(8767);
    });
  });

  it("gateway_proxies_to_remote_when_healthy_and_keeps_local_lazy", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const remoteCache = join(dir, "remote-cache");
      const localCache = join(dir, "local-cache");
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir: remoteCache,
        syncIntervalSeconds: 0,
      });

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          ...DEFAULT_TWO_LEVEL_CONFIG.remote,
          url: `${remote.url}/mcp`,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: localCache,
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const notifRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });
        expect(notifRes.status).toBe(202);

        const searchRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(searchRes.status).toBe(200);
        const json = (await searchRes.json()) as any;
        expect(json.result.content[0].text).toContain("Plan body for $ARGUMENTS.");

        const healthRes = await fetch(`${gw.url}/healthz`);
        expect(healthRes.status).toBe(200);
        const health = (await healthRes.json()) as any;
        expect(health.mode).toBe("gateway");
        expect(health.activeLevel).toBe("remote");

        // Level 2 local cache MUST remain uninitialized while remote is healthy
        expect(existsSync(join(localCache, "index.db"))).toBe(false);
      } finally {
        await gw.close();
        await remote.close();
      }
    });
  });

  it("gateway_failover_when_remote_dies_or_returns_503_and_recovers", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const localCache = join(dir, "local-cache");
      let remoteHealthy = true;

      const mockRemote = createServer((req, res) => {
        if (!remoteHealthy) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              mode: "remote",
              activeLevel: "remote",
              sha: "remote-sha",
              commandCount: 1,
              rssBytes: process.memoryUsage().rss,
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "remote-spb-plan" }] },
          })
        );
      });
      await new Promise<void>((resolve) => mockRemote.listen(0, "127.0.0.1", () => resolve()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 500,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 150,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: localCache,
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        // Flip remote to 503 — BOTH request 1 and request 2 must return 200 with matching id
        remoteHealthy = false;
        const responses: Array<{ status: number; json: any }> = [];
        for (let i = 0; i < 2; i++) {
          const r = await fetch(`${gw.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: "cmd_get", arguments: { name: "spb-plan" } },
            }),
          });
          responses.push({ status: r.status, json: (await r.json()) as any });
        }
        expect(responses[0].status).toBe(200);
        expect(responses[0].json.id).toBe(1);
        expect(responses[0].json.result.content[0].text).toContain("Plan body for $ARGUMENTS.");

        expect(responses[1].status).toBe(200);
        expect(responses[1].json.id).toBe(2);
        expect(responses[1].json.result.content[0].text).toContain("Plan body for $ARGUMENTS.");

        const hLocal = (await (await fetch(`${gw.url}/healthz`)).json()) as any;
        expect(hLocal.activeLevel).toBe("local");

        // Restore remote and wait for recovery probe
        remoteHealthy = true;
        let recovered = false;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 80));
          const h = (await (await fetch(`${gw.url}/healthz`)).json()) as any;
          if (h.activeLevel === "remote") {
            recovered = true;
            break;
          }
        }
        expect(recovered).toBe(true);
      } finally {
        await gw.close();
        await new Promise<void>((resolve) => mockRemote.close(() => resolve()));
      }
    });
  });

  it("gateway_returns_503_if_both_remote_and_local_disabled_or_empty", async () => {
    await withTempDir(async (dir) => {
      const deadServer = createServer((_, res) => {
        res.writeHead(503);
        res.end();
      });
      await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", () => resolve()));
      const addr = deadServer.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${addr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 300,
          failureThreshold: 1,
          recoveryProbeIntervalMs: 60000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          enabled: false,
          cacheDir: join(dir, "empty-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const res = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        });
        expect(res.status).toBe(503);

        const health = await fetch(`${gw.url}/healthz`);
        expect(health.status).toBe(503);
      } finally {
        await gw.close();
        await new Promise<void>((resolve) => deadServer.close(() => resolve()));
      }
    });
  });

  it("stdio_bridge_forwards_jsonrpc_initialize_and_tools_call", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir: join(dir, "remote-cache"),
        syncIntervalSeconds: 0,
      });

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          ...DEFAULT_TWO_LEVEL_CONFIG.remote,
          url: `${remote.url}/mcp`,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let outText = "";
        stdout.on("data", (chunk) => {
          outText += chunk.toString("utf-8");
        });

        const bridgePromise = runStdioBridge({
          gatewayUrl: `${gw.url}/mcp`,
          stdin,
          stdout,
        });

        stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
        stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
        stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }) + "\n"
        );
        stdin.end();

        await bridgePromise;

        const lines = outText
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        expect(lines).toHaveLength(2);
        expect(lines[0].id).toBe(1);
        expect(lines[0].result.serverInfo.name).toBe("cmd-pallet");
        expect(lines[1].id).toBe(2);
        expect(lines[1].result.content[0].text).toContain("Plan body for $ARGUMENTS.");
      } finally {
        await gw.close();
        await remote.close();
      }
    });
  });

  it("gateway_single_transient_failure_serves_local_without_flipping_sticky_level", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const localCache = join(dir, "local-cache");
      let remoteHealthy = false;

      const mockRemote = createServer((req, res) => {
        if (!remoteHealthy) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "transient outage" }));
          return;
        }
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              mode: "remote",
              activeLevel: "remote",
              sha: "remote-sha",
              commandCount: 1,
              rssBytes: process.memoryUsage().rss,
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 8,
            result: { content: [{ type: "text", text: "remote-spb-plan" }] },
          })
        );
      });
      await new Promise<void>((resolve) => mockRemote.listen(0, "127.0.0.1", () => resolve()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 500,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: localCache,
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        // Request 1 fails transiently -> served immediately via L2 local fallback with id 7
        const res1 = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(res1.status).toBe(200);
        const j1 = (await res1.json()) as any;
        expect(j1.id).toBe(7);
        expect(j1.result.content[0].text).toContain("Plan body for $ARGUMENTS.");

        // Restore remote before threshold (2) was reached; request 2 must hit remote directly
        remoteHealthy = true;
        const res2 = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 8,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(res2.status).toBe(200);
        const j2 = (await res2.json()) as any;
        expect(j2.id).toBe(8);
        expect(j2.result.content[0].text).toBe("remote-spb-plan");

        const health = (await (await fetch(`${gw.url}/healthz`)).json()) as any;
        expect(health.activeLevel).toBe("remote");
      } finally {
        await gw.close();
        await new Promise<void>((resolve) => mockRemote.close(() => resolve()));
      }
    });
  });

  it("gateway_503_preserves_jsonrpc_id_when_local_disabled_or_corrupt_index", async () => {
    await withTempDir(async (dir) => {
      const deadServer = createServer((_, res) => {
        res.writeHead(503);
        res.end();
      });
      await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", () => resolve()));
      const addr = deadServer.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");

      // Case A: local.enabled = false
      const gwDisabled = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${addr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 300,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 60000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          enabled: false,
          cacheDir: join(dir, "disabled-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        for (const reqId of [1, 0, "abc-id"]) {
          const res = await fetch(`${gwDisabled.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: reqId,
              method: "tools/list",
              params: {},
            }),
          });
          expect(res.status).toBe(503);
          const json = (await res.json()) as any;
          expect(json.id).toBe(reqId);
          expect(json.error.code).toBe(-32001);
        }
      } finally {
        await gwDisabled.close();
      }

      // Case B: corrupt index.db + unreachable repoUrl -> must return 503 (NOT 500) with preserved id
      const corruptCache = join(dir, "corrupt-cache");
      mkdirSync(corruptCache, { recursive: true });
      writeFileSync(join(corruptCache, "index.db"), "not-a-sqlite-db", "utf-8");

      const gwCorrupt = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${addr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 300,
          failureThreshold: 1,
          recoveryProbeIntervalMs: 60000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          enabled: true,
          repoUrl: join(dir, "nonexistent-repo.git"),
          cacheDir: corruptCache,
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const res = await fetch(`${gwCorrupt.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(res.status).toBe(503);
        const json = (await res.json()) as any;
        expect(json.id).toBe(9);
        expect(json.error.code).toBe(-32001);

        const health = await fetch(`${gwCorrupt.url}/healthz`);
        expect(health.status).toBe(503);
      } finally {
        await gwCorrupt.close();
        await new Promise<void>((resolve) => deadServer.close(() => resolve()));
      }
    });
  });

  it("stdio_bridge_zero_drop_on_first_request_after_remote_dies", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir: join(dir, "remote-cache"),
        syncIntervalSeconds: 0,
      });

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          ...DEFAULT_TWO_LEVEL_CONFIG.remote,
          url: `${remote.url}/mcp`,
          failureThreshold: 2,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const responses: any[] = [];
        let buf = "";
        stdout.on("data", (chunk) => {
          buf += chunk.toString("utf-8");
          const parts = buf.split("\n");
          buf = parts.pop() ?? "";
          for (const p of parts) {
            if (p.trim()) responses.push(JSON.parse(p));
          }
        });

        const bridgePromise = runStdioBridge({
          gatewayUrl: `${gw.url}/mcp`,
          stdin,
          stdout,
        });

        // 1. Initialize while remote is healthy
        stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
        while (responses.length < 1) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(responses[0].id).toBe(1);

        // 2. Kill remote before next tools/call
        await remote.close();

        // 3. First tools/call after remote dies must succeed immediately with id: 4
        stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }) + "\n"
        );
        stdin.end();
        await bridgePromise;

        expect(responses).toHaveLength(2);
        expect(responses[1].id).toBe(4);
        expect(responses[1].result.content[0].text).toContain("Plan body for $ARGUMENTS.");
      } finally {
        await gw.close();
      }
    });
  });

  it("stdio_bridge_honors_CMD_PALLET_GATEWAY_URL_without_mcp_suffix", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir: join(dir, "remote-cache"),
        syncIntervalSeconds: 0,
      });

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          ...DEFAULT_TWO_LEVEL_CONFIG.remote,
          url: `${remote.url}/mcp`,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let outText = "";
        stdout.on("data", (chunk) => {
          outText += chunk.toString("utf-8");
        });

        const bridgePromise = runStdioBridge({
          env: { CMD_PALLET_GATEWAY_URL: gw.url },
          stdin,
          stdout,
        } as any);

        stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping", params: {} }) + "\n");
        stdin.end();
        await bridgePromise;

        const parsed = JSON.parse(outText.trim());
        expect(parsed.id).toBe(21);
        expect(parsed.result).toEqual({});
      } finally {
        await gw.close();
        await remote.close();
      }
    });
  });

  it("normalizeGatewayMcpUrl_and_gateway_local_isError_and_413_contract", async () => {
    expect(normalizeGatewayMcpUrl("http://127.0.0.1:8767")).toBe("http://127.0.0.1:8767/mcp");
    expect(normalizeGatewayMcpUrl("http://127.0.0.1:8767/")).toBe("http://127.0.0.1:8767/mcp");
    expect(normalizeGatewayMcpUrl("http://127.0.0.1:8767/mcp")).toBe("http://127.0.0.1:8767/mcp");
    expect(normalizeGatewayMcpUrl("http://127.0.0.1:8767/mcp/")).toBe("http://127.0.0.1:8767/mcp");

    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          ...DEFAULT_TWO_LEVEL_CONFIG.remote,
          enabled: false,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const missRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 31,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "missing-cmd" } },
          }),
        });
        expect(missRes.status).toBe(200);
        const missJson = (await missRes.json()) as any;
        expect(missJson.id).toBe(31);
        expect(missJson.result?.isError).toBe(true);
        expect(missJson.result?.content[0].text).toContain("No command named missing-cmd");

        const bigPayload = "y".repeat(1048576 + 128);
        const bigRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bigPayload,
        });
        expect(bigRes.status).toBe(413);
      } finally {
        await gw.close();
      }
    });
  });

  it("cli_bridge_verb_precedence_url_over_CMD_PALLET_GATEWAY_URL", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: { ...DEFAULT_TWO_LEVEL_CONFIG.remote, enabled: false },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const binPath = resolve(process.cwd(), "bin/cmd-pallet.js");
        const pingPayload = JSON.stringify({ jsonrpc: "2.0", id: 41, method: "ping", params: {} }) + "\n";

        const runBridgeCli = (args: string[], extraEnv: Record<string, string>) =>
          new Promise<string>((resolveOut, rejectOut) => {
            const child = spawn(process.execPath, [binPath, ...args], {
              env: { ...process.env, ...extraEnv },
              stdio: ["pipe", "pipe", "pipe"],
            });
            let out = "";
            let err = "";
            child.stdout.on("data", (d) => {
              out += d.toString("utf-8");
            });
            child.stderr.on("data", (d) => {
              err += d.toString("utf-8");
            });
            child.on("error", rejectOut);
            child.on("close", (code) => {
              if (code !== 0) {
                rejectOut(new Error(`bridge exited ${code}: ${err}`));
              } else {
                resolveOut(out);
              }
            });
            child.stdin.end(pingPayload);
          });

        // 1. CMD_PALLET_GATEWAY_URL without /mcp suffix works via CLI `bridge`
        const out1 = await runBridgeCli(["bridge"], { CMD_PALLET_GATEWAY_URL: gw.url });
        expect(JSON.parse(out1.trim()).id).toBe(41);
        expect(JSON.parse(out1.trim()).result).toEqual({});

        // 2. --url overrides CMD_PALLET_GATEWAY_URL
        const out2 = await runBridgeCli(["bridge", "--url", gw.url], {
          CMD_PALLET_GATEWAY_URL: "http://127.0.0.1:1",
        });
        expect(JSON.parse(out2.trim()).id).toBe(41);
        expect(JSON.parse(out2.trim()).result).toEqual({});
      } finally {
        await gw.close();
      }
    });
  });

  it("gateway_streams_sse_passthrough_beyond_timeout_and_cleans_up_on_disconnect", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      let secondChunkTimer: NodeJS.Timeout | null = null;
      let holdOpenDisconnectSeen = false;
      let holdOpenTimer: NodeJS.Timeout | null = null;
      const holdOpenResponses: ServerResponse[] = [];

      const mockRemote = createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              mode: "remote",
              activeLevel: "remote",
              sha: "sse-sha",
              commandCount: 1,
              rssBytes: process.memoryUsage().rss,
            })
          );
          return;
        }
        let body = "";
        req.on("data", (d) => {
          body += d.toString("utf-8");
        });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { id?: number };
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
          });
          if (parsed.id === 10) {
            res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 10, part: 1 })}\n\n`);
            secondChunkTimer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) {
                res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 10, part: 2 })}\n\n`);
              }
            }, 220);
          } else {
            holdOpenResponses.push(res);
            res.on("close", () => {
              holdOpenDisconnectSeen = true;
            });
            res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 11, part: 1 })}\n\n`);
            holdOpenTimer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) res.end();
            }, 5000);
          }
        });
      });

      await new Promise<void>((resolveListen) => mockRemote.listen(0, "127.0.0.1", () => resolveListen()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 120,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        // 1. Streaming SSE beyond timeoutMs (220ms > 120ms), verifying chunk 1 arrives before stream ends
        const sseResult = await new Promise<{
          status: number;
          contentType: string;
          cacheControl: string;
          firstChunkAt: number;
          endAt: number;
          text: string;
        }>((resolveReq, rejectReq) => {
          const startedAt = Date.now();
          let firstChunkAt = 0;
          let text = "";
          const req = httpRequest(
            `${gw.url}/mcp`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "text/event-stream",
              },
            },
            (res) => {
              res.on("data", (chunk: Buffer) => {
                if (!firstChunkAt) firstChunkAt = Date.now() - startedAt;
                text += chunk.toString("utf-8");
              });
              res.on("end", () => {
                resolveReq({
                  status: res.statusCode ?? 0,
                  contentType: String(res.headers["content-type"] || ""),
                  cacheControl: String(res.headers["cache-control"] || ""),
                  firstChunkAt,
                  endAt: Date.now() - startedAt,
                  text,
                });
              });
              res.on("error", rejectReq);
            }
          );
          req.on("error", rejectReq);
          req.end(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping", params: {} }));
        });

        expect(sseResult.status).toBe(200);
        expect(sseResult.contentType).toContain("text/event-stream");
        expect(sseResult.cacheControl).toBe("no-cache");
        expect(sseResult.text).toContain('"part":1');
        expect(sseResult.text).toContain('"part":2');
        expect(sseResult.firstChunkAt).toBeLessThan(150);
        expect(sseResult.endAt).toBeGreaterThanOrEqual(200);

        // 2. Client disconnect tears down upstream SSE stream promptly
        await new Promise<void>((resolveAbort, rejectAbort) => {
          const req = httpRequest(
            `${gw.url}/mcp`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "text/event-stream",
              },
            },
            (res) => {
              res.once("data", () => {
                req.destroy();
                setTimeout(() => resolveAbort(), 60);
              });
              res.on("error", () => {
                // expected on destroy
              });
            }
          );
          req.on("error", () => {
            // expected on destroy
          });
          req.end(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping", params: {} }));
          setTimeout(() => rejectAbort(new Error("SSE disconnect test timed out")), 1500);
        });

        for (let i = 0; i < 10 && !holdOpenDisconnectSeen; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(holdOpenDisconnectSeen).toBe(true);
      } finally {
        if (secondChunkTimer) clearTimeout(secondChunkTimer);
        if (holdOpenTimer) clearTimeout(holdOpenTimer);
        for (const r of holdOpenResponses) {
          if (!r.destroyed) r.destroy();
        }
        await gw.close();
        mockRemote.closeIdleConnections?.();
        await new Promise<void>((resolveClose) => mockRemote.close(() => resolveClose()));
      }
    });
  });

  it("gateway_times_out_slow_upstream_body_and_falls_back_to_local", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const openResponses: Array<import("node:http").ServerResponse> = [];

      const mockRemote = createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", mode: "remote", activeLevel: "remote", sha: "s", commandCount: 1, rssBytes: 1 }));
          return;
        }
        openResponses.push(res);
        // Send headers immediately, then stall the JSON body forever
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.write('{"jsonrpc":"2.0",');
      });
      await new Promise<void>((resolveListen) => mockRemote.listen(0, "127.0.0.1", () => resolveListen()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 150,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const res = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 77,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
          signal: AbortSignal.timeout(3000),
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        expect(json.id).toBe(77);
        expect(json.result.content[0].text).toContain("Plan body for $ARGUMENTS.");
      } finally {
        for (const r of openResponses) {
          if (!r.destroyed) r.destroy();
        }
        await gw.close();
        mockRemote.closeIdleConnections?.();
        await new Promise<void>((resolveClose) => mockRemote.close(() => resolveClose()));
      }
    });
  });

  it("gateway_recovers_from_mid_body_upstream_drop_via_local_fallback", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const mockRemote = createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", mode: "remote", activeLevel: "remote", sha: "s", commandCount: 1, rssBytes: 1 }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": "120",
        });
        res.write('{"jsonrpc":"2.0","id":88');
        setTimeout(() => {
          res.socket?.destroy();
        }, 15);
      });
      await new Promise<void>((resolveListen) => mockRemote.listen(0, "127.0.0.1", () => resolveListen()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 500,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const res = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 88,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        expect(json.id).toBe(88);
        expect(json.result.content[0].text).toContain("Plan body for $ARGUMENTS.");
      } finally {
        await gw.close();
        mockRemote.closeIdleConnections?.();
        await new Promise<void>((resolveClose) => mockRemote.close(() => resolveClose()));
      }
    });
  });

  it("gateway_preserves_4xx_body_and_handles_https_upstream_fallback", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const mockRemote = createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", mode: "remote", activeLevel: "remote", sha: "s", commandCount: 1, rssBytes: 1 }));
          return;
        }
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 91, error: { code: -32600, message: "Bad request" } }));
      });
      await new Promise<void>((resolveListen) => mockRemote.listen(0, "127.0.0.1", () => resolveListen()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      const gw4xx = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 500,
          failureThreshold: 2,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache-4xx"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const res400 = await fetch(`${gw4xx.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 91, method: "ping" }),
        });
        expect(res400.status).toBe(400);
        const j400 = (await res400.json()) as any;
        expect(j400.error.message).toBe("Bad request");
        const h = (await (await fetch(`${gw4xx.url}/healthz`)).json()) as any;
        expect(h.activeLevel).toBe("remote");
      } finally {
        await gw4xx.close();
        mockRemote.closeIdleConnections?.();
        await new Promise<void>((resolveClose) => mockRemote.close(() => resolveClose()));
      }

      // Unreachable https:// endpoint routes via node:https and falls back cleanly to local
      const gwHttps = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `https://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 300,
          failureThreshold: 1,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache-https"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const resHttps = await fetch(`${gwHttps.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 92,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(resHttps.status).toBe(200);
        const jHttps = (await resHttps.json()) as any;
        expect(jHttps.id).toBe(92);
        expect(jHttps.result.content[0].text).toContain("Plan body for $ARGUMENTS.");
      } finally {
        await gwHttps.close();
      }
    });
  });

  it("gateway_local_hot_reloads_index_db_atomically_under_concurrent_requests", async () => {
    await withTempDir(async (dir) => {
      const localCache = join(dir, "local-cache");
      const localRepoDir = join(localCache, "repo");
      const stagingCache = join(dir, "staging-cache");
      const stagingRepoDir = join(dir, "staging-repo");
      mkdirSync(join(localRepoDir, "cmds/pi"), { recursive: true });
      mkdirSync(join(stagingRepoDir, "cmds/pi"), { recursive: true });

      const sha1 = "1111111111111111111111111111111111111111";
      const sha2 = "2222222222222222222222222222222222222222";
      const sha3 = "3333333333333333333333333333333333333333";

      writeFileSync(
        join(localRepoDir, "cmds/pi/cmd-a.md"),
        "---\ndescription: Initial command A\n---\nBody for cmd-a.\n",
        "utf-8"
      );
      const indexDb = buildFtsIndex({
        repoDir: localRepoDir,
        cacheDir: localCache,
        sha: sha1,
        commands: [
          {
            name: "cmd-a",
            description: "Initial command A",
            relPath: "cmds/pi/cmd-a.md",
            format: "md",
            sha: sha1,
          },
        ],
      });

      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          ...DEFAULT_TWO_LEVEL_CONFIG.remote,
          enabled: false,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          enabled: true,
          repoUrl: join(dir, "unreachable-remote.git"),
          cacheDir: localCache,
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        // 1. Initial local query & /healthz check
        const initHealth = (await (await fetch(`${gw.url}/healthz`)).json()) as any;
        expect(initHealth.activeLevel).toBe("local");
        expect(initHealth.sha).toBe(sha1);

        const getARes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 101,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "cmd-a" } },
          }),
        });
        expect(getARes.status).toBe(200);
        const getAJson = (await getARes.json()) as any;
        expect(getAJson.result.isError).toBeUndefined();
        expect(getAJson.result.content[0].text).toContain("Body for cmd-a.");

        // 2. Build next index.db (sha2, cmd-a + cmd-b) out-of-band and stage on same fs
        writeFileSync(
          join(stagingRepoDir, "cmds/pi/cmd-a.md"),
          "---\ndescription: Initial command A\n---\nBody for cmd-a.\n",
          "utf-8"
        );
        writeFileSync(
          join(stagingRepoDir, "cmds/pi/cmd-b.md"),
          "---\ndescription: Swapped command B\n---\nBody for cmd-b.\n",
          "utf-8"
        );
        const builtNext = buildFtsIndex({
          repoDir: stagingRepoDir,
          cacheDir: stagingCache,
          sha: sha2,
          commands: [
            {
              name: "cmd-a",
              description: "Initial command A",
              relPath: "cmds/pi/cmd-a.md",
              format: "md",
              sha: sha2,
            },
            {
              name: "cmd-b",
              description: "Swapped command B",
              relPath: "cmds/pi/cmd-b.md",
              format: "md",
              sha: sha2,
            },
          ],
        });
        const nextDb = join(localCache, "index.next.db");
        renameSync(builtNext, nextDb);

        // 3. Fire concurrent cmd_search & cmd_get requests while atomically swapping index.db
        const postMcp = async (id: number, name: string, args: Record<string, unknown>) => {
          const res = await fetch(`${gw.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          });
          return { status: res.status, json: (await res.json()) as any };
        };

        const batchPromises: Array<Promise<{ status: number; json: any }>> = [];
        for (let i = 0; i < 20; i++) {
          if (i === 7) {
            writeFileSync(
              join(localRepoDir, "cmds/pi/cmd-b.md"),
              "---\ndescription: Swapped command B\n---\nBody for cmd-b.\n",
              "utf-8"
            );
            renameSync(nextDb, indexDb);
          }
          batchPromises.push(
            postMcp(200 + i * 2, "cmd_search", { query: "cmd" }),
            postMcp(201 + i * 2, "cmd_get", { name: "cmd-a" })
          );
        }

        const results = await Promise.all(batchPromises);
        for (const r of results) {
          expect(r.status).toBe(200);
          expect(r.json.error).toBeUndefined();
          expect(r.json.result?.isError).toBeUndefined();
        }

        // 4. Immediately after swap, /healthz must reflect sha2 and cmd_get("cmd-b") must succeed
        const afterHealth = (await (await fetch(`${gw.url}/healthz`)).json()) as any;
        expect(afterHealth.status).toBe("ok");
        expect(afterHealth.activeLevel).toBe("local");
        expect(afterHealth.sha).toBe(sha2);
        expect(afterHealth.commandCount).toBe(2);

        const getBRes = await postMcp(300, "cmd_get", { name: "cmd-b" });
        expect(getBRes.status).toBe(200);
        expect(getBRes.json.result.isError).toBeUndefined();
        expect(getBRes.json.result.content[0].text).toContain("Body for cmd-b.");

        // 5. Transient corrupt file swap must NOT crash gateway; keeps existing reader until valid swap
        const badDb = join(localCache, "index.bad.db");
        writeFileSync(badDb, "corrupt-sqlite-payload", "utf-8");
        renameSync(badDb, indexDb);

        const duringBad = await postMcp(301, "cmd_get", { name: "cmd-b" });
        expect(duringBad.status).toBe(200);
        expect(duringBad.json.result.isError).toBeUndefined();
        expect(duringBad.json.result.content[0].text).toContain("Body for cmd-b.");

        writeFileSync(
          join(stagingRepoDir, "cmds/pi/cmd-c.md"),
          "---\ndescription: Recovered command C\n---\nBody for cmd-c.\n",
          "utf-8"
        );
        const builtV3 = buildFtsIndex({
          repoDir: stagingRepoDir,
          cacheDir: stagingCache,
          sha: sha3,
          commands: [
            {
              name: "cmd-c",
              description: "Recovered command C",
              relPath: "cmds/pi/cmd-c.md",
              format: "md",
              sha: sha3,
            },
          ],
        });
        const v3Db = join(localCache, "index.v3.db");
        renameSync(builtV3, v3Db);
        renameSync(v3Db, indexDb);

        const recoveredHealth = (await (await fetch(`${gw.url}/healthz`)).json()) as any;
        expect(recoveredHealth.sha).toBe(sha3);
        expect(recoveredHealth.commandCount).toBe(1);
        const getCRes = await postMcp(302, "cmd_get", { name: "cmd-c" });
        expect(getCRes.status).toBe(200);
        expect(getCRes.json.result.content[0].text).toContain("Body for cmd-c.");
      } finally {
        await gw.close();
      }
    });
  });

  it("gap3_stdio_bridge_synthesizes_jsonrpc_error_on_non_json_or_empty_and_retries_econnrefused", async () => {
    await withTempDir(async () => {
      // (a) & (b) & (c): 502 plain text, 503 empty body, 503 non-JSON-RPC JSON
      let mode: "502_text" | "503_empty" | "503_non_rpc" = "502_text";
      const badServer = createServer((_req, res) => {
        if (mode === "502_text") {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("Bad Gateway");
        } else if (mode === "503_empty") {
          res.writeHead(503);
          res.end();
        } else {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
        }
      });
      await new Promise<void>((resolveListen) => badServer.listen(0, "127.0.0.1", () => resolveListen()));
      const bAddr = badServer.address();
      if (!bAddr || typeof bAddr === "string") throw new Error("bad addr");

      try {
        for (const m of ["502_text", "503_empty", "503_non_rpc"] as const) {
          mode = m;
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          let outText = "";
          stdout.on("data", (chunk) => {
            outText += chunk.toString("utf-8");
          });

          const bridgePromise = runStdioBridge({
            gatewayUrl: `http://127.0.0.1:${bAddr.port}/mcp`,
            stdin,
            stdout,
          });
          stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\n");
          stdin.end();
          await bridgePromise;

          const parsed = JSON.parse(outText.trim());
          expect(parsed.jsonrpc).toBe("2.0");
          expect(parsed.id).toBe(9);
          expect(parsed.error?.code).toBe(-32000);
        }
      } finally {
        await new Promise<void>((resolveClose) => badServer.close(() => resolveClose()));
      }

      // (d) ECONNREFUSED port starts listening ~70ms later -> bounded retry succeeds
      const probeServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }));
      });
      // Reserve an ephemeral port, close it, then re-bind after 70ms
      await new Promise<void>((resolveListen) => probeServer.listen(0, "127.0.0.1", () => resolveListen()));
      const pAddr = probeServer.address();
      if (!pAddr || typeof pAddr === "string") throw new Error("bad addr");
      const reservedPort = pAddr.port;
      await new Promise<void>((resolveClose) => probeServer.close(() => resolveClose()));

      const delayedServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }));
      });
      const listenTimer = setTimeout(() => {
        delayedServer.listen(reservedPort, "127.0.0.1");
      }, 70);

      try {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let outText = "";
        stdout.on("data", (chunk) => {
          outText += chunk.toString("utf-8");
        });
        const bridgePromise = runStdioBridge({
          gatewayUrl: `http://127.0.0.1:${reservedPort}/mcp`,
          stdin,
          stdout,
        });
        stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\n");
        stdin.end();
        await bridgePromise;

        const parsed = JSON.parse(outText.trim());
        expect(parsed.id).toBe(9);
        expect(parsed.result).toEqual({});
      } finally {
        clearTimeout(listenTimer);
        await new Promise<void>((resolveClose) => delayedServer.close(() => resolveClose()));
      }
    });
  });

  it("gap4_normalizes_remote_url_in_config_and_gateway_and_fails_over_on_404", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const cfgTrailing = loadTwoLevelConfig({
        CMD_PALLET_CONFIG: join(dir, "missing.json"),
        CMD_PALLET_REMOTE_URL: "http://127.0.0.1:18766/mcp/",
      });
      expect(cfgTrailing.remote.url).toBe("http://127.0.0.1:18766/mcp");
      const cfgBare = loadTwoLevelConfig({
        CMD_PALLET_CONFIG: join(dir, "missing.json"),
        CMD_PALLET_REMOTE_URL: "http://127.0.0.1:18766",
      });
      expect(cfgBare.remote.url).toBe("http://127.0.0.1:18766/mcp");

      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir: join(dir, "remote-cache"),
        syncIntervalSeconds: 0,
      });

      try {
        for (const rawRemoteUrl of [`${remote.url}/mcp/`, `${remote.url}`]) {
          const gw = await startGatewayServer({
            ...DEFAULT_TWO_LEVEL_CONFIG,
            remote: {
              ...DEFAULT_TWO_LEVEL_CONFIG.remote,
              url: rawRemoteUrl,
            },
            local: {
              ...DEFAULT_TWO_LEVEL_CONFIG.local,
              repoUrl: bareDir,
              cacheDir: join(dir, "local-cache"),
            },
            gateway: { host: "127.0.0.1", port: 0 },
          });
          try {
            const hRes = await fetch(`${gw.url}/healthz`);
            expect(hRes.status).toBe(200);
            const pingRes = await fetch(`${gw.url}/mcp`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
            });
            expect(pingRes.status).toBe(200);
            expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
          } finally {
            await gw.close();
          }
        }
      } finally {
        await remote.close();
      }

      // Upstream 404 on /mcp triggers local fallback rather than forwarding 404
      const server404 = createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", mode: "remote", activeLevel: "remote", sha: "s", commandCount: 1, rssBytes: 1 }));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
      await new Promise<void>((resolveListen) => server404.listen(0, "127.0.0.1", () => resolveListen()));
      const addr404 = server404.address();
      if (!addr404 || typeof addr404 === "string") throw new Error("bad addr");

      const gw404 = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${addr404.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 500,
          failureThreshold: 1,
          recoveryProbeIntervalMs: 60_000,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache-404"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const res = await fetch(`${gw404.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "spb-plan" } },
          }),
        });
        expect(res.status).toBe(200);
        const j = (await res.json()) as any;
        expect(j.id).toBe(5);
        expect(j.result.content[0].text).toContain("Plan body for $ARGUMENTS.");
      } finally {
        await gw404.close();
        await new Promise<void>((resolveClose) => server404.close(() => resolveClose()));
      }
    });
  });

  it("gap5_recovery_during_local_init_avoids_503_and_recovery_probe_does_not_overlap", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      let remoteHealthy = false;
      let slowHealthDelayMs = 0;
      let inFlightHealth = 0;
      let maxInFlightHealth = 0;

      const mockRemote = createServer((req, res) => {
        if (req.url === "/healthz") {
          inFlightHealth += 1;
          if (inFlightHealth > maxInFlightHealth) maxInFlightHealth = inFlightHealth;
          const finish = () => {
            inFlightHealth -= 1;
            if (!remoteHealthy) {
              res.writeHead(503);
              res.end();
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                status: "ok",
                mode: "remote",
                activeLevel: "remote",
                sha: "rec-sha",
                commandCount: 1,
                rssBytes: 1,
              })
            );
          };
          if (slowHealthDelayMs > 0) {
            setTimeout(finish, slowHealthDelayMs);
          } else {
            finish();
          }
          return;
        }
        if (!remoteHealthy) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 10, result: {} }));
      });
      await new Promise<void>((resolveListen) => mockRemote.listen(0, "127.0.0.1", () => resolveListen()));
      const rAddr = mockRemote.address();
      if (!rAddr || typeof rAddr === "string") throw new Error("bad addr");

      // Part A: Recovery mid-localInitPromise returns 200 (never spurious 503)
      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 500,
          failureThreshold: 1,
          recoveryProbeIntervalMs: 80,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache-race"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const flipTimer = setTimeout(() => {
          remoteHealthy = true;
        }, 30);
        const res = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }),
        });
        clearTimeout(flipTimer);
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        expect(json.id).toBe(10);
        expect(json.result).toEqual({});
      } finally {
        await gw.close();
      }

      // Part B: probeInFlight prevents overlapping health probes when interval < probe latency
      remoteHealthy = false;
      slowHealthDelayMs = 150;
      inFlightHealth = 0;
      maxInFlightHealth = 0;

      const gwOverlap = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: {
          enabled: true,
          url: `http://127.0.0.1:${rAddr.port}/mcp`,
          healthPath: "/healthz",
          timeoutMs: 400,
          failureThreshold: 1,
          recoveryProbeIntervalMs: 50,
        },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          enabled: false,
          cacheDir: join(dir, "disabled-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        await fetch(`${gwOverlap.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        await new Promise((r) => setTimeout(r, 320));
        expect(maxInFlightHealth).toBe(1);
      } finally {
        await gwOverlap.close();
        mockRemote.closeIdleConnections?.();
        await new Promise<void>((resolveClose) => mockRemote.close(() => resolveClose()));
      }
    });
  });

  it("gap7_and_gap10_local_gateway_guards_toString_null_sse_case_and_jsonrpc_id_params", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const gw = await startGatewayServer({
        ...DEFAULT_TWO_LEVEL_CONFIG,
        remote: { ...DEFAULT_TWO_LEVEL_CONFIG.remote, enabled: false },
        local: {
          ...DEFAULT_TWO_LEVEL_CONFIG.local,
          repoUrl: bareDir,
          cacheDir: join(dir, "local-cache"),
        },
        gateway: { host: "127.0.0.1", port: 0 },
      });

      try {
        const searchObjRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "cmd_search", arguments: { query: { toString: null } } },
          }),
        });
        expect(searchObjRes.status).toBe(200);
        const searchObj = (await searchObjRes.json()) as any;
        expect(searchObj.id).toBe(2);
        expect(searchObj.result?.isError).toBe(true);

        const sseRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "TEXT/EVENT-STREAM" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

        const badIdRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: { bad: 1 }, method: "ping" }),
        });
        expect(badIdRes.status).toBe(400);
        expect(((await badIdRes.json()) as any).error?.code).toBe(-32600);

        const badParamsRes = await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping", params: [1, 2] }),
        });
        expect(badParamsRes.status).toBe(400);
        expect(((await badParamsRes.json()) as any).error?.code).toBe(-32602);
      } finally {
        await gw.close();
      }
    });
  });
});
