import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DEFAULT_TWO_LEVEL_CONFIG, loadTwoLevelConfig } from "../src/config.ts";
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
        // Flip remote to 503
        remoteHealthy = false;
        let lastRes: Response | null = null;
        for (let i = 0; i < 2; i++) {
          lastRes = await fetch(`${gw.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: "cmd_get", arguments: { name: "spb-plan" } },
            }),
          });
        }
        expect(lastRes!.status).toBe(200);
        const fallbackJson = (await lastRes!.json()) as any;
        expect(fallbackJson.result.content[0].text).toContain("Plan body for $ARGUMENTS.");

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
});
