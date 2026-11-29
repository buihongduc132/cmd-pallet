/**
 * cmd-pallet — CLI entry point and dispatcher
 */

import { dispatch } from "./dispatch.ts";
import type { IoStreams } from "./types.ts";
import { parseArgs } from "./flags.ts";
import { getVerb } from "./verbs.ts";
import { actionOf, recordUsage, REPO_ROOT, resolveUsageDir } from "./usage.ts";
import { maybeSync } from "./usage-sync.ts";

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { hostname } from "node:os";

const CMD_ACTIONS = new Set(["read", "get", "run"]);

/** Count one invocation in the usage store. Silent; never throws. */
export function recordInvocation(
  argv: string[],
  env: Record<string, string | undefined>,
  usage?: { cmd?: string },
): void {
  try {
    if (env.CMD_PALLET_USAGE === "0") return;
    const parsed = parseArgs(argv);
    const verb = parsed.verb?.toLowerCase();
    const known = verb !== undefined && getVerb(verb) !== undefined;
    const action = actionOf(verb, parsed.flags, known);
    const cmd = CMD_ACTIONS.has(action) ? usage?.cmd : undefined;
    // linked worktree → no default store (explicit CMD_PALLET_USAGE_DIR still records)
    const dir = resolveUsageDir(env);
    if (!dir) return;
    recordUsage({ dir, host: hostname(), action, cmd });
    const rawMin = env.CMD_PALLET_USAGE_SYNC_MIN?.trim();
    const syncMin = rawMin ? Number(rawMin) : NaN;
    // invalid / unset → maybeSync default (10 min)
    const debounceMin = Number.isFinite(syncMin) && syncMin >= 0 ? syncMin : undefined;
    maybeSync({ repoDir: REPO_ROOT, usageDir: dir, debounceMin });
  } catch {
    // usage bookkeeping must never affect the CLI
  }
}

export async function runCli(
  argv: string[],
  io?: IoStreams
): Promise<number> {
  const usage: { cmd?: string } = {};
  const ioWithUsage: IoStreams = { ...io, usage };
  try {
    return await dispatch(argv, ioWithUsage);
  } finally {
    try {
      recordInvocation(argv, io?.env ?? process.env, usage);
    } catch {
      // ignore
    }
  }
}

let epipeInstalled = false;

export function installEpipeHandlers(): void {
  if (epipeInstalled) return;
  epipeInstalled = true;
  const onError = (err: NodeJS.ErrnoException) => {
    if (err && err.code === "EPIPE") {
      process.exitCode = 0;
      process.exit(0);
    }
    throw err;
  };
  process.stdout.on("error", onError);
  process.stderr.on("error", onError);
}

function drainStream(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || stream.writableEnded || stream.writableFinished) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const onError = (err: NodeJS.ErrnoException) => {
      if (err && err.code === "EPIPE") {
        process.exitCode = 0;
      }
      done();
    };
    stream.once("error", onError);
    stream.once("close", done);
    try {
      stream.write("", () => done());
    } catch {
      done();
    }
  });
}

export async function drainAndExit(exitCode: number): Promise<never> {
  installEpipeHandlers();
  await Promise.all([drainStream(process.stdout), drainStream(process.stderr)]);
  const finalCode = process.exitCode !== undefined ? Number(process.exitCode) : exitCode;
  process.exitCode = finalCode;
  process.exit(finalCode);
}

export async function main(): Promise<void> {
  installEpipeHandlers();
  const exitCode = await runCli(process.argv.slice(2));
  await drainAndExit(exitCode);
}

// Auto-run if executed directly
if (
  process.argv[1] &&
  (import.meta.url === `file://${process.argv[1]}` ||
    resolve(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
    process.exit(1);
  });
}
