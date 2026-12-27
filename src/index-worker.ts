/**
 * cmd-pallet — out-of-band sparse-git sync + FTS5 index builder worker
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildFtsIndex, FtsCommandIndex } from "./fts-index.ts";
import { loadCommandsFromSparseDir, syncFromRemote } from "./git-sync.ts";
import type { GitSyncOptions } from "./types.ts";

const raw = process.argv[2];
if (!raw) {
  process.stderr.write("Missing sync options JSON\n");
  process.exit(2);
}

const opts = JSON.parse(raw) as GitSyncOptions;
const syncRes = await syncFromRemote(opts);
const indexDbPath = join(opts.cacheDir, "index.db");

let needsBuild = syncRes.changed || !existsSync(indexDbPath);
if (!needsBuild) {
  let existing: FtsCommandIndex | null = null;
  try {
    existing = FtsCommandIndex.open(indexDbPath, syncRes.repoDir);
    if (existing.sha() !== syncRes.sha) {
      needsBuild = true;
    }
  } catch {
    needsBuild = true;
  } finally {
    existing?.close();
  }
}

if (needsBuild) {
  const commands = loadCommandsFromSparseDir(syncRes.repoDir, syncRes.sha);
  buildFtsIndex({
    repoDir: syncRes.repoDir,
    cacheDir: opts.cacheDir,
    sha: syncRes.sha,
    commands,
  });
}

process.stdout.write(JSON.stringify(syncRes) + "\n");
