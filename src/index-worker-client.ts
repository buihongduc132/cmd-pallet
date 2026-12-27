/**
 * cmd-pallet — lightweight out-of-band index-worker launcher (zero heavy imports)
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { GitSyncOptions, GitSyncResult } from "./types.ts";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(__dirname, "../src");
const distRoot = resolve(__dirname, "../dist");

export function hasFreshDistTree(
  dir: string = srcRoot,
  distDir: string = distRoot,
  relBase = ""
): boolean {
  if (!existsSync(distDir)) return false;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const fullSrc = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!hasFreshDistTree(fullSrc, distDir, rel)) return false;
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        const distFile = join(distDir, rel.replace(/\.ts$/, ".js"));
        if (!existsSync(distFile)) return false;
        if (statSync(fullSrc).mtimeMs > statSync(distFile).mtimeMs) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function runOutOfBandIndexWorker(
  opts: GitSyncOptions
): Promise<GitSyncResult> {
  const distWorker = join(distRoot, "index-worker.js");
  const srcWorker = join(srcRoot, "index-worker.ts");
  const useDist =
    existsSync(distWorker) &&
    (!existsSync(srcRoot) || hasFreshDistTree(srcRoot, distRoot));

  const payload = JSON.stringify({
    repoUrl: opts.repoUrl,
    branch: opts.branch || "main",
    cacheDir: opts.cacheDir,
    sparsePaths: opts.sparsePaths,
    timeoutMs: opts.timeoutMs,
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
    timeout: (opts.timeoutMs ?? 30_000) + 15_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

  return JSON.parse(stdout.trim()) as GitSyncResult;
}
