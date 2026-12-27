import { describe, it, expect } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { searchCommands } from "../src/fuzzy.ts";
import type { ExternalCommand } from "../src/types.ts";
import { withTempDir } from "./helpers.ts";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const binPath = resolve(__dirname, "../bin/cmd-pallet.js");

describe("Multi-Token Fuzzy Search & EPIPE-Safe Drain", () => {
  const commands: ExternalCommand[] = [
    {
      name: "mqa-drive-chain",
      description: "Drive a Multica staged ticket chain",
      content: "Sleep-check-unblock a Multica staged ticket chain until e2e gates finish.",
      source: { agent: "pi", scope: "global", filePath: "/cmds/mqa-drive-chain.md" },
    },
    {
      name: "spb-plan",
      description: "Superpower plan workflow",
      content: "Plan, gotcha-strip loop, subagent dev, review, verify.",
      source: { agent: "pi", scope: "global", filePath: "/cmds/spb-plan.md" },
    },
    {
      name: "ticket-helper",
      description: "mqa drive chain utility",
      content: "Helper without hyphenated name.",
      source: { agent: "pi", scope: "global", filePath: "/cmds/ticket-helper.md" },
    },
    {
      name: "doc-notes",
      description: "Documentation notes",
      content: "Mentions mqa and drive and chain in body only.",
      source: { agent: "pi", scope: "global", filePath: "/cmds/doc-notes.md" },
    },
  ];

  it('matches multi-token query "mqa drive chain" to mqa-drive-chain ranked first', () => {
    const results = searchCommands(commands, "mqa drive chain");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].name).toBe("mqa-drive-chain");
    // Name (x3) > description (x2) > body (x1)
    const names = results.map((c) => c.name);
    expect(names.indexOf("mqa-drive-chain")).toBeLessThan(names.indexOf("ticket-helper"));
    expect(names.indexOf("ticket-helper")).toBeLessThan(names.indexOf("doc-notes"));
  });

  it('matches hyphenated query "drive-chain" to mqa-drive-chain', () => {
    const results = searchCommands(commands, "drive-chain");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].name).toBe("mqa-drive-chain");
  });

  it('returns full list for whitespace-only query "   " without throwing', () => {
    const results = searchCommands(commands, "   ");
    expect(results).toEqual(commands);
  });

  it("requires every token to match across command fields", () => {
    const results = searchCommands(commands, "mqa nonexistenttoken");
    expect(results).toEqual([]);
  });

  it("exits 0 on cmd-pallet list | head -n 3 without EPIPE crash (both with and without NODE_OPTIONS strip-types)", async () => {
    await withTempDir((dir) => {
      const cmdsDir = join(dir, "cmds");
      mkdirSync(cmdsDir, { recursive: true });
      // Create enough commands (>100KB output) so stdout overflows the pipe buffer and triggers EPIPE when head exits
      for (let i = 0; i < 600; i++) {
        writeFileSync(
          join(cmdsDir, `cmd-epipe-test-${String(i).padStart(4, "0")}.md`),
          `---\ndescription: ${"Long description padding for EPIPE test ".repeat(5)} #${i}\n---\nBody ${i}\n`,
          "utf-8"
        );
      }
      writeFileSync(
        join(dir, "unify-cmd.json"),
        JSON.stringify({
          agents: {
            claude: { enabled: true, globalDir: cmdsDir, recursive: false },
          },
          custom: [],
        }),
        "utf-8"
      );

      for (const nodeOpts of ["", "--experimental-strip-types --no-warnings=ExperimentalWarning"]) {
        const res = spawnSync(
          "bash",
          [
            "-eo",
            "pipefail",
            "-c",
            `lines=$("${process.execPath}" "${binPath}" list | head -n 3 | wc -l); echo "lines=$lines"`,
          ],
          {
            cwd: dir,
            encoding: "utf-8",
            env: {
              ...process.env,
              NODE_OPTIONS: nodeOpts,
              PI_CODING_AGENT_DIR: dir,
              CMD_PALLET_CACHE_TTL: "0",
              CMD_PALLET_USAGE: "0",
            },
          }
        );
        // With -eo pipefail: cmd-pallet exiting non-zero (e.g. 141 SIGPIPE or 1 EPIPE) fails bash immediately without masking
        expect(res.stderr, `stderr (${nodeOpts}): ${res.stderr}`).not.toContain("EPIPE");
        expect(res.status, `exit=${res.status}, stderr (${nodeOpts}): ${res.stderr}`).toBe(0);
        expect(res.stdout, `stdout=${res.stdout}, stderr (${nodeOpts}): ${res.stderr}`).toContain("lines=3");
      }
    });
  });
});
