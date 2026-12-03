import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  syncFromRemote,
  loadCommandsFromSparseDir,
  parseCommandMarkdown,
  readCommandBody,
} from "../src/git-sync.ts";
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

function createFixtureBareRepo(baseDir: string): { bareDir: string; workDir: string; initialSha: string } {
  const bareDir = join(baseDir, "remote.git");
  const workDir = join(baseDir, "work");
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  git(bareDir, ["init", "--bare", "--initial-branch=main"]);
  git(workDir, ["init", "--initial-branch=main"]);
  git(workDir, ["remote", "add", "origin", bareDir]);

  mkdirSync(join(workDir, "cmds/pi/_references/ops"), { recursive: true });
  mkdirSync(join(workDir, "cmds/opencode/ospx"), { recursive: true });
  mkdirSync(join(workDir, "cmd-family"), { recursive: true });
  mkdirSync(join(workDir, "unrelated-dir"), { recursive: true });

  writeFileSync(
    join(workDir, "cmds/pi/spb-plan.md"),
    "---\nname: spb-plan\ndescription: Superpower plan workflow\nargument-hint: \"<design>\"\n---\n\n$ARGUMENTS\n\nPlan body.\n",
    "utf-8"
  );
  // Headerless markdown command (like bounded-find.md)
  writeFileSync(
    join(workDir, "cmds/pi/bounded-find.md"),
    "# bounded-find — one-repository file discovery\n\nUse bounded-find instead of raw find.\n",
    "utf-8"
  );
  writeFileSync(
    join(workDir, "cmds/pi/_references/ops/ignored.md"),
    "---\ndescription: Should never be indexed\n---\nIgnored.\n",
    "utf-8"
  );
  // Directory symlink to _references/ops
  symlinkSync("_references/ops", join(workDir, "cmds/pi/ops"));
  // Broken symlink
  symlinkSync("./nonexistent.md", join(workDir, "cmds/pi/broken.md"));
  // Valid file symlink
  symlinkSync("./spb-plan.md", join(workDir, "cmds/pi/linked.md"));

  // Canonical ospx command
  writeFileSync(
    join(workDir, "cmds/opencode/ospx/01-ospx-onboard.md"),
    "---\ndescription: Guided onboarding\n---\n\nOnboard body.\n",
    "utf-8"
  );
  // Sparse checkout should exclude unrelated-dir
  writeFileSync(join(workDir, "unrelated-dir/secret.md"), "should not be checked out\n", "utf-8");
  writeFileSync(join(workDir, "cmd-family/spb.yml"), "family: spb\n", "utf-8");

  git(workDir, ["add", "-A"]);
  git(workDir, ["commit", "--no-verify", "-m", "initial fixture"]);
  git(workDir, ["push", "-u", "origin", "main"]);
  const initialSha = git(workDir, ["rev-parse", "HEAD"]);
  return { bareDir, workDir, initialSha };
}

describe("Sparse-Git Remote Sync Engine", () => {
  it("sync_initial_clone_sparse_and_deduped_count", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, initialSha } = createFixtureBareRepo(dir);
      const cacheDir = join(dir, "cache");

      const res = await syncFromRemote({
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
      });

      expect(res.changed).toBe(true);
      expect(res.stale).toBe(false);
      expect(res.sha).toBe(initialSha);
      expect(existsSync(join(res.repoDir, "unrelated-dir"))).toBe(false);

      const cmds = loadCommandsFromSparseDir(res.repoDir, res.sha);
      const names = cmds.map((c) => c.name);

      expect(names).toContain("spb-plan");
      expect(names).toContain("bounded-find");
      expect(names).toContain("linked");
      expect(names).toContain("ospx__01-ospx-onboard");
      expect(names).not.toContain("ignored");
      expect(names).not.toContain("ops");
      expect(names).not.toContain("broken");
      expect(cmds).toHaveLength(4);

      const bounded = cmds.find((c) => c.name === "bounded-find")!;
      expect(bounded.description).toContain("bounded-find — one-repository file discovery");
      const spb = cmds.find((c) => c.name === "spb-plan")!;
      expect(spb.argumentHint).toBe("<design>");
    });
  });

  it("sync_sha_gate_no_fetch_when_unchanged", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, initialSha } = createFixtureBareRepo(dir);
      const cacheDir = join(dir, "cache");

      const first = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      expect(first.changed).toBe(true);

      const second = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      expect(second.changed).toBe(false);
      expect(second.stale).toBe(false);
      expect(second.sha).toBe(initialSha);
    });
  });

  it("sync_new_commit_updates_sha_and_returns_changed", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, workDir, initialSha } = createFixtureBareRepo(dir);
      const cacheDir = join(dir, "cache");

      const first = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      expect(first.sha).toBe(initialSha);

      writeFileSync(
        join(workDir, "cmds/pi/new-cmd.md"),
        "---\ndescription: Newly added command\n---\nNew body.\n",
        "utf-8"
      );
      git(workDir, ["add", "cmds/pi/new-cmd.md"]);
      git(workDir, ["commit", "--no-verify", "-m", "add new-cmd"]);
      git(workDir, ["push", "origin", "main"]);
      const newSha = git(workDir, ["rev-parse", "HEAD"]);

      const second = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      expect(second.changed).toBe(true);
      expect(second.stale).toBe(false);
      expect(second.sha).toBe(newSha);

      const cmds = loadCommandsFromSparseDir(second.repoDir, second.sha);
      expect(cmds.map((c) => c.name)).toContain("new-cmd");
    });
  });

  it("sync_offline_fallback_preserves_stale_checkout", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, initialSha } = createFixtureBareRepo(dir);
      const cacheDir = join(dir, "cache");

      const first = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });
      expect(first.sha).toBe(initialSha);

      const offline = await syncFromRemote({
        repoUrl: join(dir, "nonexistent-remote.git"),
        branch: "main",
        cacheDir,
        timeoutMs: 3000,
      });

      expect(offline.changed).toBe(false);
      expect(offline.stale).toBe(true);
      expect(offline.sha).toBe(initialSha);
      expect(offline.error).toBeTruthy();

      const cmds = loadCommandsFromSparseDir(offline.repoDir, offline.sha);
      expect(cmds.map((c) => c.name)).toContain("spb-plan");
    });
  });

  it("readCommandBody_blocks_path_traversal", async () => {
    await withTempDir(async (dir) => {
      const { bareDir } = createFixtureBareRepo(dir);
      const cacheDir = join(dir, "cache");
      const res = await syncFromRemote({ repoUrl: bareDir, branch: "main", cacheDir });

      expect(() => readCommandBody(res.repoDir, "../../etc/passwd")).toThrow();
      expect(() => readCommandBody(res.repoDir, "/etc/passwd")).toThrow();

      const body = readCommandBody(res.repoDir, "cmds/pi/spb-plan.md");
      expect(body).toContain("Plan body.");
    });
  });

  it("parseCommandMarkdown_handles_headerless_hr_and_sets_format", () => {
    const crossCheck = parseCommandMarkdown(
      "$ARGUMENTS\n\n---\n\nThis is call `cross-check` (cross-check) workflow.\n",
      "cmd_sessions__cross_check"
    );
    expect(crossCheck.format).toBe("headerless");
    expect(crossCheck.description).toBe("This is call `cross-check` (cross-check) workflow.");

    const pureHr = parseCommandMarkdown("$ARGUMENTS\n\n---\n***\n___\n", "pure-hr");
    expect(pureHr.format).toBe("headerless");
    expect(pureHr.description).toBe("cli-agent-cmd: pure-hr");

    const withFm = parseCommandMarkdown(
      "---\ndescription: Frontmatter command\n---\n\nBody.\n",
      "with-fm"
    );
    expect(withFm.format).toBe("md");
    expect(withFm.description).toBe("Frontmatter command");
  });

  it("syncFromRemote_recovers_from_partial_corrupt_git_dir", async () => {
    await withTempDir(async (dir) => {
      const { bareDir, initialSha } = createFixtureBareRepo(dir);
      const cacheDir = join(dir, "cache");
      const partialGitDir = join(cacheDir, "repo", ".git");
      mkdirSync(partialGitDir, { recursive: true });
      writeFileSync(join(cacheDir, "repo", "junk.txt"), "partial", "utf-8");

      const res = await syncFromRemote({
        repoUrl: bareDir,
        branch: "main",
        cacheDir,
      });
      expect(res.changed).toBe(true);
      expect(res.stale).toBe(false);
      expect(res.sha).toBe(initialSha);
      expect(existsSync(join(res.repoDir, "junk.txt"))).toBe(false);
    });
  });

  it("syncFromRemote_uses_no_local_shallow_clone_avoiding_full_object_copy", async () => {
    await withTempDir(async (dir) => {
      const { workDir } = createFixtureBareRepo(dir);
      // Add an unrelated commit with a large binary/text blob in history
      writeFileSync(join(workDir, "unrelated-dir/blob.txt"), "Z".repeat(512 * 1024), "utf-8");
      git(workDir, ["add", "unrelated-dir/blob.txt"]);
      git(workDir, ["commit", "--no-verify", "-m", "large unrelated commit"]);

      writeFileSync(
        join(workDir, "cmds/pi/latest.md"),
        "---\ndescription: Latest cmd\n---\nLatest.\n",
        "utf-8"
      );
      git(workDir, ["add", "cmds/pi/latest.md"]);
      git(workDir, ["commit", "--no-verify", "-m", "latest commit"]);

      const cacheDir = join(dir, "cache");
      const res = await syncFromRemote({
        repoUrl: workDir,
        branch: "main",
        cacheDir,
      });
      expect(res.changed).toBe(true);
      // With --no-local + --depth=1, shallow file exists in cloned .git
      expect(existsSync(join(res.repoDir, ".git", "shallow"))).toBe(true);
      expect(existsSync(join(res.repoDir, "unrelated-dir"))).toBe(false);
    });
  });

  it("gap6_scanMarkdownDir_skips_escaping_symlinks_without_leaking_or_crashing_buildFtsIndex", async () => {
    await withTempDir(async (dir) => {
      const { buildFtsIndex } = await import("../src/fts-index.ts");
      const outsidePath = join(dir, "outside.md");
      writeFileSync(outsidePath, "TOP_SECRET_LINE\nSecret body\n", "utf-8");

      const repoDir = join(dir, "repo");
      mkdirSync(join(repoDir, "cmds/pi"), { recursive: true });
      writeFileSync(
        join(repoDir, "cmds/pi/spb-plan.md"),
        "---\ndescription: Valid command\n---\nValid body.\n",
        "utf-8"
      );
      symlinkSync(outsidePath, join(repoDir, "cmds/pi/escape.md"));

      const cmds = loadCommandsFromSparseDir(repoDir, "sha1");
      expect(cmds.map((c) => c.name)).toEqual(["spb-plan"]);
      expect(JSON.stringify(cmds)).not.toContain("TOP_SECRET_LINE");

      const dbPath = buildFtsIndex({
        repoDir,
        cacheDir: join(dir, "cache"),
        sha: "sha1",
        commands: cmds,
      });
      expect(existsSync(dbPath)).toBe(true);
    });
  });

  it("gap9_parseCommandMarkdown_handles_empty_frontmatter_bom_and_multi_hr_headerless", () => {
    const emptyFm = parseCommandMarkdown("---\n---\nActual body\n", "a");
    expect(emptyFm.format).toBe("md");
    expect(emptyFm.body).toBe("Actual body\n");
    expect(emptyFm.description).toBe("Actual body");

    const bomFm = parseCommandMarkdown("\uFEFF---\ndescription: Bom\n---\nBody\n", "b");
    expect(bomFm.format).toBe("md");
    expect(bomFm.description).toBe("Bom");
    expect(bomFm.body).toBe("Body\n");

    const multiHr = parseCommandMarkdown("---\nSection 1\n---\nSection 2\n", "c");
    expect(multiHr.format).toBe("headerless");
    expect(multiHr.body).toContain("Section 1");
    expect(multiHr.body).toContain("Section 2");
  });
});
