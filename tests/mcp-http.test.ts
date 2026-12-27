import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { buildFtsIndex, FtsCommandIndex } from "../src/fts-index.ts";
import { loadCommandsFromSparseDir, syncFromRemote } from "../src/git-sync.ts";
import { hasFreshDistTree } from "../src/index-worker-client.ts";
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

  it("mcp_tool_errors_set_isError_true_while_valid_calls_omit_it", async () => {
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

      const callRaw = async (name: string, args: Record<string, unknown>, id = 1) => {
        const res = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as any;
      };

      try {
        const badSub = await callRaw("cmd_palette", { subaction: "destroy" }, 10);
        expect(badSub.result?.isError).toBe(true);
        expect(badSub.result?.content[0].text).toContain("unknown subaction: destroy");

        const emptySub = await callRaw("cmd_palette", { subaction: "" }, 11);
        expect(emptySub.result?.isError).toBe(true);

        const missingReadName = await callRaw("cmd_palette", { subaction: "read" }, 12);
        expect(missingReadName.result?.isError).toBe(true);
        expect(missingReadName.result?.content[0].text).toBe("Usage: /cmd read <name>");

        const missingRunName = await callRaw("cmd_palette", { subaction: "run" }, 13);
        expect(missingRunName.result?.isError).toBe(true);
        expect(missingRunName.result?.content[0].text).toBe("Usage: /cmd run <name> [args]");

        const missGet = await callRaw("cmd_get", { name: "does-not-exist" }, 14);
        expect(missGet.result?.isError).toBe(true);
        expect(missGet.result?.content[0].text).toContain("No command named does-not-exist");

        const missPaletteRead = await callRaw("cmd_palette", { subaction: "read", name: "nope" }, 15);
        expect(missPaletteRead.result?.isError).toBe(true);
        expect(missPaletteRead.result?.content[0].text).toContain("No command named nope");

        const missPaletteRun = await callRaw("cmd_palette", { subaction: "run", name: "nope" }, 16);
        expect(missPaletteRun.result?.isError).toBe(true);
        expect(missPaletteRun.result?.content[0].text).toContain("No command named nope");

        const okGet = await callRaw("cmd_get", { name: "spb-plan" }, 17);
        expect(okGet.result?.isError).not.toBe(true);
        expect(okGet.result?.content[0].text).toContain("Plan for $ARGUMENTS");
      } finally {
        await remote.close();
      }
    });
  });

  it("outOfBandIndex_rebuilds_when_index_db_sha_mismatches_or_corrupt", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, workDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");

      // Seed cacheDir at shaA (4 commands)
      const syncA = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      const cmdsA = loadCommandsFromSparseDir(syncA.repoDir, syncA.sha);
      buildFtsIndex({ repoDir: syncA.repoDir, cacheDir, sha: syncA.sha, commands: cmdsA });
      const shaA = syncA.sha;

      // Advance remote to shaB (5 commands) and update repoDir to shaB, leaving stale index.db at shaA
      writeFileSync(
        join(workDir, "cmds/pi/extra-cmd.md"),
        "---\ndescription: Extra command at shaB\n---\nExtra body.\n",
        "utf-8"
      );
      git(workDir, ["add", "cmds/pi/extra-cmd.md"]);
      git(workDir, ["commit", "--no-verify", "-m", "add extra-cmd"]);
      git(workDir, ["push", "origin", "main"]);

      // Sync repoDir only to shaB via a separate temp or direct sync, then overwrite index.db with stale shaA db
      const staleCopy = join(dir, "stale-index.db");
      const { copyFileSync } = await import("node:fs");
      copyFileSync(join(cacheDir, "index.db"), staleCopy);
      const syncB = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      expect(syncB.sha).not.toBe(shaA);
      copyFileSync(staleCopy, join(cacheDir, "index.db"));

      const remote1 = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
        outOfBandIndex: true,
      });
      try {
        const health1 = (await (await fetch(`${remote1.url}/healthz`)).json()) as any;
        expect(health1.status).toBe("ok");
        expect(health1.sha).toBe(syncB.sha);
        expect(health1.commandCount).toBe(5);
      } finally {
        await remote1.close();
      }

      // Now corrupt index.db while repoDir is already at syncB.sha (changed === false)
      writeFileSync(join(cacheDir, "index.db"), "corrupt-sqlite-bytes", "utf-8");
      const remote2 = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
        outOfBandIndex: true,
      });
      try {
        const health2 = (await (await fetch(`${remote2.url}/healthz`)).json()) as any;
        expect(health2.status).toBe("ok");
        expect(health2.sha).toBe(syncB.sha);
        expect(health2.commandCount).toBe(5);
      } finally {
        await remote2.close();
      }
    });
  });

  it("hasFreshDistTree_detects_missing_or_stale_nested_and_sibling_dist_files", async () => {
    await withTempDir(async (dir) => {
      const { utimesSync } = await import("node:fs");
      const srcDir = join(dir, "src");
      const distDir = join(dir, "dist");
      mkdirSync(join(srcDir, "nested"), { recursive: true });
      mkdirSync(join(distDir, "nested"), { recursive: true });

      const baseSec = Math.floor(Date.now() / 1000) - 60;
      const srcA = join(srcDir, "cli.ts");
      const srcB = join(srcDir, "nested", "helper.ts");
      const srcDts = join(srcDir, "types.d.ts");
      const distA = join(distDir, "cli.js");
      const distB = join(distDir, "nested", "helper.js");

      writeFileSync(srcA, "export const a = 1;\n", "utf-8");
      writeFileSync(srcB, "export const b = 2;\n", "utf-8");
      writeFileSync(srcDts, "export type T = string;\n", "utf-8");
      writeFileSync(distA, "export const a = 1;\n", "utf-8");
      writeFileSync(distB, "export const b = 2;\n", "utf-8");

      utimesSync(srcA, baseSec, baseSec);
      utimesSync(srcB, baseSec, baseSec);
      utimesSync(distA, baseSec + 10, baseSec + 10);
      utimesSync(distB, baseSec + 10, baseSec + 10);

      expect(hasFreshDistTree(srcDir, distDir)).toBe(true);

      // Make nested src file newer than its dist file -> must return false
      utimesSync(srcB, baseSec + 20, baseSec + 20);
      expect(hasFreshDistTree(srcDir, distDir)).toBe(false);

      // Restore nested dist freshness, then delete distB -> must return false
      utimesSync(distB, baseSec + 30, baseSec + 30);
      expect(hasFreshDistTree(srcDir, distDir)).toBe(true);

      const { rmSync } = await import("node:fs");
      rmSync(distB);
      expect(hasFreshDistTree(srcDir, distDir)).toBe(false);
    });
  });

  it("gap2_inprocess_server_rebuilds_zero_byte_and_corrupt_index_db_on_unchanged_sha", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createRemoteRepo(dir);
      const cacheDir = join(dir, "cache");

      const remote1 = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
        outOfBandIndex: false,
      });
      await remote1.close();

      // Case A: 0-byte index.db while SHA is unchanged
      writeFileSync(join(cacheDir, "index.db"), "", "utf-8");
      const remoteZero = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
        outOfBandIndex: false,
      });
      try {
        const res = await fetch(`${remoteZero.url}/healthz`);
        expect(res.status).toBe(200);
        const h = (await res.json()) as any;
        expect(h.commandCount).toBe(4);
      } finally {
        await remoteZero.close();
      }

      // Case B: corrupt bytes in index.db while SHA is unchanged
      writeFileSync(join(cacheDir, "index.db"), "corrupt", "utf-8");
      const remoteCorrupt = await startRemoteHttpServer({
        host: "127.0.0.1",
        port: 0,
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
        syncIntervalSeconds: 0,
        outOfBandIndex: false,
      });
      try {
        const res = await fetch(`${remoteCorrupt.url}/healthz`);
        expect(res.status).toBe(200);
        const h = (await res.json()) as any;
        expect(h.commandCount).toBe(4);
      } finally {
        await remoteCorrupt.close();
      }
    });
  });

  it("gap7_and_gap10_guards_toString_null_case_insensitive_sse_and_jsonrpc_id_params", async () => {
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
        // Gap 7: {"toString": null} in cmd_search, cmd_get, cmd_palette, and tool name
        const searchObjRes = await fetch(`${remote.url}/mcp`, {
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

        const getObjRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "cmd_get", arguments: { name: { toString: null } } },
          }),
        });
        expect(getObjRes.status).toBe(200);
        const getObj = (await getObjRes.json()) as any;
        expect(getObj.id).toBe(3);
        expect(getObj.result?.isError).toBe(true);

        const toolNameObjRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: { toString: null }, arguments: {} },
          }),
        });
        expect(toolNameObjRes.status).toBe(200);
        const toolNameObj = (await toolNameObjRes.json()) as any;
        expect(toolNameObj.id).toBe(4);
        expect(toolNameObj.error?.code).toBe(-32602);

        // Gap 10 (a): Case-insensitive Accept: TEXT/EVENT-STREAM
        const sseRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "TEXT/EVENT-STREAM",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping", params: {} }),
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
        const sseText = await sseRes.text();
        expect(sseText).toContain('"id":10');

        // Gap 10 (b): Invalid JSON-RPC id types -> 400 -32600
        for (const badId of [{ bad: 1 }, true, [1]]) {
          const badIdRes = await fetch(`${remote.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: badId, method: "ping" }),
          });
          expect(badIdRes.status).toBe(400);
          const j = (await badIdRes.json()) as any;
          expect(j.id).toBeNull();
          expect(j.error?.code).toBe(-32600);
        }

        // Gap 10 (c): Invalid params (array) -> 400 -32602
        const badParamsRes = await fetch(`${remote.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping", params: [1, 2] }),
        });
        expect(badParamsRes.status).toBe(400);
        const badParamsJson = (await badParamsRes.json()) as any;
        expect(badParamsJson.id).toBe(12);
        expect(badParamsJson.error?.code).toBe(-32602);
      } finally {
        await remote.close();
      }
    });
  });

  it("gap11_startRemoteHttpServer_and_cli_serve_expand_tilde_cache_dir", async () => {
    await withTempDir(async (dir) => {
      const { existsSync } = await import("node:fs");
      const { spawn } = await import("node:child_process");
      const { resolve } = await import("node:path");
      const { bareDir } = createRemoteRepo(dir);
      const fakeHome = join(dir, "home");
      const workCwd = join(dir, "cwd");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(workCwd, { recursive: true });

      // 1. Direct startRemoteHttpServer with ~/... cacheDir
      const origHome = process.env.HOME;
      process.env.HOME = fakeHome;
      let remote: Awaited<ReturnType<typeof startRemoteHttpServer>> | null = null;
      try {
        remote = await startRemoteHttpServer({
          host: "127.0.0.1",
          port: 0,
          repoUrl: bareDir,
          branch: "main",
          cacheDir: "~/direct-tilde-cache",
          syncIntervalSeconds: 0,
          outOfBandIndex: false,
        });
        expect(existsSync(join(fakeHome, "direct-tilde-cache", "index.db"))).toBe(true);
        expect(existsSync(join(process.cwd(), "~"))).toBe(false);
      } finally {
        if (remote) await remote.close();
        process.env.HOME = origHome;
      }

      // 2. CLI `serve --cache-dir ~/cli-tilde-cache` subprocess
      const binPath = resolve(process.cwd(), "bin/cmd-pallet.js");
      await new Promise<void>((resolveProc, rejectProc) => {
        const child = spawn(
          process.execPath,
          [
            binPath,
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--cache-dir",
            "~/cli-tilde-cache",
            "--repo-url",
            bareDir,
            "--sync-interval",
            "0",
          ],
          {
            cwd: workCwd,
            env: { ...process.env, HOME: fakeHome },
            stdio: ["ignore", "pipe", "pipe"],
          }
        );
        let out = "";
        let err = "";
        let killed = false;
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectProc(new Error(`serve timed out; out=${out} err=${err}`));
        }, 15_000);
        child.stdout.on("data", (d) => {
          out += d.toString("utf-8");
          if (!killed && out.includes("cmd-pallet serve listening")) {
            killed = true;
            child.kill("SIGTERM");
          }
        });
        child.stderr.on("data", (d) => {
          err += d.toString("utf-8");
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code !== 0 && !killed) {
            rejectProc(new Error(`serve failed code=${code}: ${err}`));
          } else {
            resolveProc();
          }
        });
      });

      expect(existsSync(join(fakeHome, "cli-tilde-cache", "index.db"))).toBe(true);
      expect(existsSync(join(workCwd, "~"))).toBe(false);
    });
  });
});
