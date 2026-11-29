import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { buildFtsIndex, FtsCommandIndex } from "../src/fts-index.ts";
import { loadCommandsFromSparseDir, syncFromRemote } from "../src/git-sync.ts";
import { createMcpHandler, startRemoteHttpServer } from "../src/mcp-http.ts";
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

function createRemoteRepo(baseDir: string): { bareDir: string; workDir: string } {
  const bareDir = join(baseDir, "remote.git");
  const workDir = join(baseDir, "work");
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  git(bareDir, ["init", "--bare", "--initial-branch=main"]);
  git(workDir, ["init", "--initial-branch=main"]);
  git(workDir, ["remote", "add", "origin", bareDir]);

  mkdirSync(join(workDir, "cmds/pi"), { recursive: true });
  mkdirSync(join(workDir, "cmds/opencode/ospx"), { recursive: true });

  writeFileSync(
    join(workDir, "cmds/pi/spb-plan.md"),
    "---\ndescription: Superpower planning workflow\nargument-hint: \"<design>\"\n---\n\nPlan for $ARGUMENTS\n",
    "utf-8"
  );
  writeFileSync(
    join(workDir, "cmds/pi/mqa-drive-chain.md"),
    "---\ndescription: Drive Multica staged ticket chain\nargument-hint: \"<ticket-id>\"\n---\n\nDrive ticket chain $ARGUMENTS until gates pass.\n",
    "utf-8"
  );
  writeFileSync(
    join(workDir, "cmds/pi/10-plan-declarative.md"),
    "---\ndescription: Declarative idempotent plan\nargument-hint: \"<topic>\"\n---\n\nQuote and ground: $ARGUMENTS\n",
    "utf-8"
  );
  writeFileSync(
    join(workDir, "cmds/opencode/ospx/08a-ospx-bulk-archive.md"),
    "---\ndescription: Archive multiple OpenSpec changes\n---\n\nArchive all.\n",
    "utf-8"
  );

  git(workDir, ["add", "-A"]);
  git(workDir, ["commit", "--no-verify", "-m", "init"]);
  git(workDir, ["push", "-u", "origin", "main"]);
  return { bareDir, workDir };
}

async function listenHandler(
  handler: ReturnType<typeof createMcpHandler>
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Unexpected address");
  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe("Streamable HTTP MCP Server", () => {
  it("mcp_initialize_and_tools_list", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");
      const syncRes = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      const cmds = loadCommandsFromSparseDir(syncRes.repoDir, syncRes.sha);
      const dbPath = buildFtsIndex({ repoDir: syncRes.repoDir, cacheDir, sha: syncRes.sha, commands: cmds });
      const index = FtsCommandIndex.open(dbPath, syncRes.repoDir);

      const srv = await listenHandler(
        createMcpHandler(() => index, {
          mode: "remote",
          getActiveLevel: () => "remote",
          getStatus: () => ({
            status: "ok",
            mode: "remote",
            activeLevel: "remote",
            sha: index.sha(),
            commandCount: index.metaCount(),
            rssBytes: process.memoryUsage().rss,
          }),
        })
      );

      try {
        const initRes = await fetch(`${srv.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        expect(initRes.status).toBe(200);
        const initJson = (await initRes.json()) as any;
        expect(initJson.result.serverInfo.name).toBe("cmd-pallet");

        const notifRes = await fetch(`${srv.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });
        expect(notifRes.status).toBe(202);
        expect(await notifRes.text()).toBe("");

        const listRes = await fetch(`${srv.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        });
        expect(listRes.status).toBe(200);
        const listJson = (await listRes.json()) as any;
        const toolNames = listJson.result.tools.map((t: any) => t.name);
        expect(toolNames).toEqual(["cmd_palette", "cmd_list", "cmd_search", "cmd_get"]);
      } finally {
        await srv.close();
        index.close();
      }
    });
  });

  it("mcp_cmd_palette_list_read_run_help_and_aliases", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
      });

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        return json.result.content[0].text as string;
      };

      try {
        const listOut = await callTool("cmd_palette", { subaction: "list", query: "spb-plan" });
        expect(listOut).toContain("spb-plan");

        const readOut = await callTool("cmd_palette", { subaction: "read", name: "mqa-drive-chain" });
        expect(readOut).toContain("argument-hint: <ticket-id>");
        expect(readOut).toContain("Drive ticket chain $ARGUMENTS");

        const runOut = await callTool("cmd_palette", {
          subaction: "run",
          name: "10-plan-declarative",
          args: "remote-sync",
        });
        expect(runOut).toContain("Invoked: /10-plan-declarative remote-sync");
        expect(runOut).toContain("# 10-plan-declarative");
        expect(runOut).toContain("Quote and ground: remote-sync");

        const helpOut = await callTool("cmd_palette", { subaction: "help" });
        expect(helpOut).toContain("cmd_palette");

        const cmdListOut = await callTool("cmd_list", {});
        expect(cmdListOut).toContain("ospx__08a-ospx-bulk-archive");

        const cmdSearchOut = await callTool("cmd_search", { query: "mqa", limit: 2 });
        expect(cmdSearchOut).toContain("mqa-drive-chain");
        expect(cmdSearchOut.split("\n").length).toBeLessThanOrEqual(2);

        const missingOut = await callTool("cmd_get", { name: "does-not-exist" });
        expect(missingOut).toContain("No command named does-not-exist");
      } finally {
        await remote.close();
      }
    });
  });

  it("healthz_reports_mode_sha_count_and_rss", async () => {
    await withTempDir(async (dir) => {
      let current: FtsCommandIndex | null = null;
      const srv = await listenHandler(
        createMcpHandler(() => current, {
          mode: "remote",
          getActiveLevel: () => "remote",
          getStatus: () =>
            current
              ? {
                  status: "ok",
                  mode: "remote",
                  activeLevel: "remote",
                  sha: current.sha(),
                  commandCount: current.metaCount(),
                  rssBytes: process.memoryUsage().rss,
                }
              : {
                  status: "unavailable",
                  mode: "remote",
                  activeLevel: "remote",
                  sha: "",
                  commandCount: 0,
                  rssBytes: process.memoryUsage().rss,
                },
        })
      );

      try {
        const unavailRes = await fetch(`${srv.url}/healthz`);
        expect(unavailRes.status).toBe(503);

        const { bareDir } = createRemoteRepo(dir);
        const cacheDir = join(dir, "cache");
        const syncRes = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
        const cmds = loadCommandsFromSparseDir(syncRes.repoDir, syncRes.sha);
        const dbPath = buildFtsIndex({ repoDir: syncRes.repoDir, cacheDir, sha: syncRes.sha, commands: cmds });
        current = FtsCommandIndex.open(dbPath, syncRes.repoDir);

        const okRes = await fetch(`${srv.url}/healthz`);
        expect(okRes.status).toBe(200);
        const health = (await okRes.json()) as any;
        expect(health.status).toBe("ok");
        expect(health.mode).toBe("remote");
        expect(health.activeLevel).toBe("remote");
        expect(health.sha).toBe(syncRes.sha);
        expect(health.commandCount).toBe(4);
        expect(health.rssBytes).toBeGreaterThan(0);
      } finally {
        await srv.close();
        current?.close();
      }
    });
  });

  it("invalid_json_rpc_and_oversized_body", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
      });

      try {
        const badJsonRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{broken-json",
        });
        const badJson = (await badJsonRes.json()) as any;
        expect(badJson.error.code).toBe(-32700);

        const unknownToolRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: { name: "nonexistent_tool", arguments: {} },
          }),
        });
        const unknownTool = (await unknownToolRes.json()) as any;
        expect(unknownTool.error?.code === -32601 || unknownTool.result?.isError === true).toBe(true);

        const bigPayload = "x".repeat(1048576 + 128);
        const bigRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bigPayload,
        });
        expect(bigRes.status).toBe(413);
      } finally {
        await remote.close();
      }
    });
  });

  it("hot_index_swap_closes_old_reader_without_dropping_requests", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, workDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
      });

      try {
        const before = (await (await fetch(`${remote.url}/healthz`)).json()) as any;
        expect(before.commandCount).toBe(4);

        writeFileSync(
          join(workDir, "cmds/pi/hot-swapped.md"),
          "---\ndescription: Hot swapped command\n---\nHot swapped body.\n",
          "utf-8"
        );
        git(workDir, ["add", "cmds/pi/hot-swapped.md"]);
        git(workDir, ["commit", "--no-verify", "-m", "add hot-swapped"]);
        git(workDir, ["push", "origin", "main"]);
        const newSha = git(workDir, ["rev-parse", "HEAD"]);

        await remote.triggerSync();

        const after = (await (await fetch(`${remote.url}/healthz`)).json()) as any;
        expect(after.commandCount).toBe(5);
        expect(after.sha).toBe(newSha);

        const getRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: "hot-swapped" } },
          }),
        });
        const getJson = (await getRes.json()) as any;
        expect(getJson.result.content[0].text).toContain("Hot swapped body.");
      } finally {
        await remote.close();
      }
    });
  });

  it("outOfBandIndex_worker_syncs_and_opens_index", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");
      const remote = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
        outOfBandIndex: true,
      });

      try {
        const health = (await (await fetch(`${remote.url}/healthz`)).json()) as any;
        expect(health.status).toBe("ok");
        expect(health.commandCount).toBe(4);
      } finally {
        await remote.close();
      }
    });
  });
});
