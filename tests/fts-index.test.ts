import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  sanitizeFtsQuery,
  buildFtsIndex,
  FtsCommandIndex,
} from "../src/fts-index.ts";
import type { IndexedCommandMeta } from "../src/types.ts";
import { withTempDir } from "./helpers.ts";

function setupRepoFixtures(baseDir: string): { repoDir: string; commands: IndexedCommandMeta[] } {
  const repoDir = join(baseDir, "repo");
  mkdirSync(join(repoDir, "cmds/pi"), { recursive: true });
  mkdirSync(join(repoDir, "cmds/opencode/ospx"), { recursive: true });

  writeFileSync(
    join(repoDir, "cmds/pi/spb-plan.md"),
    "---\ndescription: Superpower planning workflow\nargument-hint: \"<design>\"\n---\n\nCreate an implementation plan for foo and bar.\n",
    "utf-8"
  );
  writeFileSync(
    join(repoDir, "cmds/pi/mqa-drive-chain.md"),
    "---\ndescription: Drive Multica ticket chain\nargument-hint: \"<ticket>\"\n---\n\nSleep-check-unblock a Multica staged ticket chain.\n",
    "utf-8"
  );
  writeFileSync(
    join(repoDir, "cmds/pi/foo-helper.md"),
    "---\ndescription: Foo bar helper\n---\n\nFoo bar baz body.\n",
    "utf-8"
  );
  writeFileSync(
    join(repoDir, "cmds/opencode/ospx/01-ospx-onboard.md"),
    "---\ndescription: Guided OpenSpec onboarding\n---\n\nWalk through OpenSpec cycle.\n",
    "utf-8"
  );

  const sha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
  const commands: IndexedCommandMeta[] = [
    {
      name: "spb-plan",
      description: "Superpower planning workflow",
      argumentHint: "<design>",
      family: "spb",
      relPath: "cmds/pi/spb-plan.md",
      format: "md",
      sha,
    },
    {
      name: "mqa-drive-chain",
      description: "Drive Multica ticket chain",
      argumentHint: "<ticket>",
      family: "mqa",
      relPath: "cmds/pi/mqa-drive-chain.md",
      format: "md",
      sha,
    },
    {
      name: "foo-helper",
      description: "Foo bar helper",
      family: "foo",
      relPath: "cmds/pi/foo-helper.md",
      format: "md",
      sha,
    },
    {
      name: "ospx__01-ospx-onboard",
      description: "Guided OpenSpec onboarding",
      family: "ospx",
      relPath: "cmds/opencode/ospx/01-ospx-onboard.md",
      format: "md",
      sha,
    },
  ];

  return { repoDir, commands };
}

describe("SQLite FTS5 Low-RAM Index", () => {
  it("buildFtsIndex_atomic_swap_delete_journal_and_cleanup", async () => {
    await withTempDir((dir) => {
      const { repoDir, commands } = setupRepoFixtures(dir);
      const cacheDir = join(dir, "cache");
      mkdirSync(cacheDir, { recursive: true });
      // Create a stale index.<oldSha>.db file to verify cleanup
      writeFileSync(join(cacheDir, "index.oldsha1234.db"), "stale", "utf-8");

      const indexDbPath = buildFtsIndex({
        repoDir,
        cacheDir,
        sha: "newsha5678",
        commands: commands.map((c) => ({ ...c, sha: "newsha5678" })),
      });

      expect(indexDbPath).toBe(join(cacheDir, "index.db"));
      expect(existsSync(indexDbPath)).toBe(true);
      expect(existsSync(join(cacheDir, "index.db-wal"))).toBe(false);
      expect(existsSync(join(cacheDir, "index.db-shm"))).toBe(false);
      const files = readdirSync(cacheDir);
      expect(files).toEqual(["index.db"]);

      const idx = FtsCommandIndex.open(indexDbPath, repoDir);
      try {
        const pragmas = idx.getPragmas();
        expect(pragmas.journalMode).toBe("delete");
        expect(pragmas.queryOnly).toBe(1);
        expect(pragmas.cacheSize).toBe(-512);
        expect(pragmas.mmapSize).toBe(0);
        expect(idx.metaCount()).toBe(4);
        expect(idx.sha()).toBe("newsha5678");
      } finally {
        idx.close();
      }
    });
  });

  it("search_sanitizes_fts5_special_chars", async () => {
    await withTempDir((dir) => {
      const { repoDir, commands } = setupRepoFixtures(dir);
      const cacheDir = join(dir, "cache");
      const dbPath = buildFtsIndex({ repoDir, cacheDir, sha: "sha1", commands });
      const idx = FtsCommandIndex.open(dbPath, repoDir);

      try {
        expect(sanitizeFtsQuery('"foo" AND NOT bar')).not.toContain("NOT");
        expect(idx.search("spb-plan").map((c) => c.name)).toContain("spb-plan");
        expect(idx.search("ospx:01").map((c) => c.name)).toContain("ospx__01-ospx-onboard");
        expect(() => idx.search('"foo" AND NOT bar')).not.toThrow();
        expect(idx.search('"foo" AND NOT bar').map((c) => c.name)).toContain("foo-helper");
        expect(idx.search("mqa-drive*").map((c) => c.name)).toContain("mqa-drive-chain");
        expect(() => idx.search("--- ::: *** ()")).not.toThrow();
      } finally {
        idx.close();
      }
    });
  });

  it("search_falls_back_to_fuzzy_on_subsequence", async () => {
    await withTempDir((dir) => {
      const { repoDir, commands } = setupRepoFixtures(dir);
      const cacheDir = join(dir, "cache");
      const dbPath = buildFtsIndex({ repoDir, cacheDir, sha: "sha1", commands });
      const idx = FtsCommandIndex.open(dbPath, repoDir);

      try {
        const hits = idx.search("spbpln");
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0].name).toBe("spb-plan");
      } finally {
        idx.close();
      }
    });
  });

  it("get_reads_body_on_demand_and_normalizes_name", async () => {
    await withTempDir((dir) => {
      const { repoDir, commands } = setupRepoFixtures(dir);
      const cacheDir = join(dir, "cache");
      const dbPath = buildFtsIndex({ repoDir, cacheDir, sha: "sha1", commands });
      const idx = FtsCommandIndex.open(dbPath, repoDir);

      try {
        const spb = idx.get("/SPB-PLAN");
        expect(spb).toBeDefined();
        expect(spb!.name).toBe("spb-plan");
        expect(spb!.body).toContain("Create an implementation plan for foo and bar.");

        const ospx = idx.get("ospx-01-ospx-onboard");
        expect(ospx).toBeDefined();
        expect(ospx!.name).toBe("ospx__01-ospx-onboard");
        expect(ospx!.body).toContain("Walk through OpenSpec cycle.");

        expect(idx.get("missing-cmd")).toBeUndefined();
      } finally {
        idx.close();
      }
    });
  });

  it("failed_build_preserves_prior_index_db", async () => {
    await withTempDir((dir) => {
      const { repoDir, commands } = setupRepoFixtures(dir);
      const cacheDir = join(dir, "cache");
      const dbPath = buildFtsIndex({ repoDir, cacheDir, sha: "goodsha", commands });

      const brokenCommands: IndexedCommandMeta[] = [
        ...commands,
        {
          name: "broken-cmd",
          description: "Broken",
          relPath: "../../etc/passwd",
          format: "md",
          sha: "badsha",
        },
      ];

      expect(() =>
        buildFtsIndex({ repoDir, cacheDir, sha: "badsha", commands: brokenCommands })
      ).toThrow();

      // Prior index.db must still be intact and readable
      const idx = FtsCommandIndex.open(dbPath, repoDir);
      try {
        expect(idx.sha()).toBe("goodsha");
        expect(idx.metaCount()).toBe(4);
        expect(idx.get("spb-plan")?.body).toContain("Create an implementation plan");
      } finally {
        idx.close();
      }
    });
  });

  it("preserves_headerless_format_across_build_and_open", async () => {
    await withTempDir((dir) => {
      const { repoDir, commands } = setupRepoFixtures(dir);
      writeFileSync(
        join(repoDir, "cmds/pi/cmd_sessions__cross_check.md"),
        "$ARGUMENTS\n\n---\n\nThis is call `cross-check` (cross-check) workflow.\n",
        "utf-8"
      );
      const withHeaderless: IndexedCommandMeta[] = [
        ...commands,
        {
          name: "cmd_sessions__cross_check",
          description: "This is call `cross-check` (cross-check) workflow.",
          relPath: "cmds/pi/cmd_sessions__cross_check.md",
          format: "headerless",
          sha: "sha-hdr",
        },
      ];
      const cacheDir = join(dir, "cache");
      const dbPath = buildFtsIndex({
        repoDir,
        cacheDir,
        sha: "sha-hdr",
        commands: withHeaderless,
      });
      const idx = FtsCommandIndex.open(dbPath, repoDir);
      try {
        const found = idx.list().find((c) => c.name === "cmd_sessions__cross_check");
        expect(found).toBeDefined();
        expect(found!.format).toBe("headerless");
        expect(found!.description).toBe("This is call `cross-check` (cross-check) workflow.");
        const mdCmd = idx.list().find((c) => c.name === "spb-plan");
        expect(mdCmd?.format).toBe("md");
      } finally {
        idx.close();
      }
    });
  });

  it("gap1_deduplicates_and_caps_tokens_for_fast_bounded_search", async () => {
    await withTempDir((dir) => {
      const repoDir = join(dir, "repo");
      mkdirSync(join(repoDir, "cmds/pi"), { recursive: true });
      const sha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
      const commands: IndexedCommandMeta[] = [];

      for (let i = 0; i < 469; i++) {
        const name = i === 0 ? "spb-plan" : `alpha-${String(i).padStart(3, "0")}`;
        const relPath = `cmds/pi/${name}.md`;
        writeFileSync(
          join(repoDir, relPath),
          `---\ndescription: Sample command ${i} for plan and alpha\n---\nBody content ${i}\n`,
          "utf-8"
        );
        commands.push({
          name,
          description: `Sample command ${i} for plan and alpha`,
          family: i === 0 ? "spb" : "alpha",
          relPath,
          format: "md",
          sha,
        });
      }

      const cacheDir = join(dir, "cache");
      const dbPath = buildFtsIndex({ repoDir, cacheDir, sha, commands });
      const idx = FtsCommandIndex.open(dbPath, repoDir);

      try {
        expect(sanitizeFtsQuery("plan ".repeat(500))).toBe('"plan"*');
        expect(sanitizeFtsQuery("Plan plan PLAN")).toBe('"Plan"*');
        const manyDistinct = Array.from({ length: 50 }, (_, i) => `tok${i}`).join(" ");
        expect(sanitizeFtsQuery(manyDistinct).split(" ").length).toBeLessThanOrEqual(24);

        const cases: Array<[string, number]> = [
          ["plan ".repeat(1000), 50],
          ["a ".repeat(500), 50],
          ["a ".repeat(200), 500],
        ];
        for (const [q, limit] of cases) {
          const t0 = performance.now();
          const hits = idx.search(q, limit);
          const elapsedMs = performance.now() - t0;
          expect(elapsedMs).toBeLessThan(100);
          expect(hits.length).toBeGreaterThan(0);
          expect(hits.length).toBeLessThanOrEqual(limit);
        }
      } finally {
        idx.close();
      }
    });
  });

  it("gap8_get_rejects_empty_grok_slug_and_traversal_paths", async () => {
    await withTempDir((dir) => {
      const repoDir = join(dir, "repo");
      mkdirSync(join(repoDir, "cmds/pi"), { recursive: true });
      writeFileSync(join(repoDir, "cmds/pi/日本語.md"), "---\ndescription: Japanese\n---\nBody jp\n", "utf-8");
      writeFileSync(join(repoDir, "cmds/pi/etc-passwd.md"), "---\ndescription: Etc passwd\n---\nBody ep\n", "utf-8");

      const sha = "sha-gap8";
      const commands: IndexedCommandMeta[] = [
        {
          name: "日本語",
          description: "Japanese",
          relPath: "cmds/pi/日本語.md",
          format: "md",
          sha,
        },
        {
          name: "etc-passwd",
          description: "Etc passwd",
          relPath: "cmds/pi/etc-passwd.md",
          format: "md",
          sha,
        },
      ];

      const dbPath = buildFtsIndex({ repoDir, cacheDir: join(dir, "cache"), sha, commands });
      const idx = FtsCommandIndex.open(dbPath, repoDir);
      try {
        expect(idx.get("../../")).toBeUndefined();
        expect(idx.get("---")).toBeUndefined();
        expect(idx.get("../../etc/passwd")).toBeUndefined();
        expect(idx.get("..\\..\\etc\\passwd")).toBeUndefined();
        expect(idx.get("日本語")?.name).toBe("日本語");
        expect(idx.get("etc-passwd")?.name).toBe("etc-passwd");
      } finally {
        idx.close();
      }
    });
  });

  it("gap2_open_throws_and_closes_handle_on_zero_byte_or_corrupt_db", async () => {
    await withTempDir((dir) => {
      const { repoDir } = setupRepoFixtures(dir);
      const zeroDb = join(dir, "zero.db");
      writeFileSync(zeroDb, "", "utf-8");
      expect(() => FtsCommandIndex.open(zeroDb, repoDir)).toThrow();

      const corruptDb = join(dir, "corrupt.db");
      writeFileSync(corruptDb, "not-a-sqlite-db", "utf-8");
      expect(() => FtsCommandIndex.open(corruptDb, repoDir)).toThrow();
    });
  });
});
