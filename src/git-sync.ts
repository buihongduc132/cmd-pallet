/**
 * cmd-pallet — sparse-git remote sync engine, SHA gate & command parser
 */

import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { grokCommandName } from "./naming.ts";
import type {
  GitSyncOptions,
  GitSyncResult,
  IndexedCommandMeta,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_SPARSE_PATHS = [
  "cmds/pi",
  "cmd-family",
  "cmds/opencode/ospx",
] as const;

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function runGit(
  args: string[],
  cwd?: string,
  timeoutMs = 30_000
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: gitEnv(),
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function lsRemoteSha(
  repoUrl: string,
  branch = "main",
  timeoutMs = 10_000
): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const out = await runGit(["ls-remote", repoUrl, ref], undefined, timeoutMs);
  const line = out.split(/\r?\n/).find((ln) => ln.trim().length > 0);
  if (!line) {
    throw new Error(`Remote ref not found: ${ref} in ${repoUrl}`);
  }
  const sha = line.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) {
    throw new Error(`Invalid SHA from git ls-remote: ${line}`);
  }
  return sha;
}

export async function ensureSparseCheckout(opts: GitSyncOptions): Promise<void> {
  const branch = opts.branch || "main";
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const sparsePaths =
    opts.sparsePaths && opts.sparsePaths.length > 0
      ? opts.sparsePaths
      : [...DEFAULT_SPARSE_PATHS];
  const repoDir = join(opts.cacheDir, "repo");

  const localHead = await readLocalHead(repoDir);
  if (!localHead) {
    if (existsSync(repoDir)) {
      rmSync(repoDir, { recursive: true, force: true });
    }
    mkdirSync(opts.cacheDir, { recursive: true });
    try {
      await runGit(
        [
          "clone",
          "--no-local",
          "--filter=blob:none",
          "--depth=1",
          "--sparse",
          "--branch",
          branch,
          opts.repoUrl,
          repoDir,
        ],
        undefined,
        timeoutMs
      );
    } catch (err) {
      rmSync(repoDir, { recursive: true, force: true });
      throw err;
    }
  }

  await runGit(
    ["-C", repoDir, "sparse-checkout", "set", "--no-cone", ...sparsePaths],
    undefined,
    timeoutMs
  );
}

async function readLocalHead(repoDir: string): Promise<string | null> {
  if (!existsSync(join(repoDir, ".git"))) return null;
  try {
    const sha = await runGit(["-C", repoDir, "rev-parse", "HEAD"], undefined, 5000);
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export async function syncFromRemote(
  opts: GitSyncOptions
): Promise<GitSyncResult> {
  const branch = opts.branch || "main";
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const sparsePaths =
    opts.sparsePaths && opts.sparsePaths.length > 0
      ? opts.sparsePaths
      : [...DEFAULT_SPARSE_PATHS];
  const repoDir = join(opts.cacheDir, "repo");
  const currentSha = await readLocalHead(repoDir);

  try {
    const remoteSha = await lsRemoteSha(opts.repoUrl, branch, timeoutMs);

    if (currentSha && currentSha === remoteSha) {
      return {
        sha: currentSha,
        changed: false,
        stale: false,
        repoDir,
      };
    }

    if (!currentSha) {
      await ensureSparseCheckout(opts);
      const clonedSha = await readLocalHead(repoDir);
      if (!clonedSha) {
        throw new Error(`Failed to resolve HEAD after cloning ${opts.repoUrl}`);
      }
      return {
        sha: clonedSha,
        changed: true,
        stale: false,
        repoDir,
      };
    }

    await runGit(
      ["-C", repoDir, "remote", "set-url", "origin", opts.repoUrl],
      undefined,
      timeoutMs
    );
    await runGit(
      ["-C", repoDir, "sparse-checkout", "set", "--no-cone", ...sparsePaths],
      undefined,
      timeoutMs
    );
    await runGit(
      ["-C", repoDir, "fetch", "--depth=1", "origin", branch],
      undefined,
      timeoutMs
    );
    await runGit(["-C", repoDir, "checkout", "-q", "FETCH_HEAD"], undefined, timeoutMs);
    const updatedSha = (await readLocalHead(repoDir)) || remoteSha;

    return {
      sha: updatedSha,
      changed: updatedSha !== currentSha,
      stale: false,
      repoDir,
    };
  } catch (err) {
    if (currentSha) {
      return {
        sha: currentSha,
        changed: false,
        stale: true,
        repoDir,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
}

export interface ParsedCommandMarkdown {
  name: string;
  description: string;
  argumentHint?: string;
  family?: string;
  format: "md" | "headerless";
  body: string;
}

function stripQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isYamlFrontmatterBlock(block: string | undefined): boolean {
  if (block === undefined) return true;
  const lines = block.split(/\r?\n/);
  let sawKeyValue = false;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_.-]*\s*:/.test(line)) {
      sawKeyValue = true;
      continue;
    }
    if (sawKeyValue && /^(?:\s+\S|\s*-\s+)/.test(line)) {
      continue;
    }
    return false;
  }
  return true;
}

export function parseCommandMarkdown(
  raw: string,
  fallbackName: string
): ParsedCommandMarkdown {
  const cleaned = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const match = cleaned.match(
    /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n([\s\S]*))?$/
  );
  const isFrontmatter = Boolean(match && isYamlFrontmatterBlock(match[1]));
  const format: "md" | "headerless" = isFrontmatter ? "md" : "headerless";
  const fm: Record<string, string> = {};
  let body = cleaned;

  if (isFrontmatter && match) {
    body = match[2] ?? "";
    const fmBlock = match[1] ?? "";
    for (const line of fmBlock.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim().toLowerCase();
        const val = stripQuotes(line.slice(idx + 1));
        if (key) fm[key] = val;
      }
    }
  }

  let description = fm.description || "";
  if (!description) {
    const firstLine = body
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .find(
        (ln) =>
          ln.length > 0 &&
          ln !== "$ARGUMENTS" &&
          !/^(?:[-*_]\s*){3,}$/.test(ln)
      );
    description = firstLine
      ? firstLine.slice(0, 300)
      : `cli-agent-cmd: ${fallbackName}`;
  }

  const argumentHint = fm["argument-hint"] || fm.argumenthint || undefined;
  const family = fm.family || undefined;

  return {
    name: fallbackName,
    description,
    argumentHint,
    family,
    format,
    body,
  };
}

function scanMarkdownDir(
  realRoot: string,
  dir: string,
  relPrefix: string,
  nameFn: (stem: string) => string,
  defaultFamily: string,
  sha: string,
  seen: Set<string>,
  out: IndexedCommandMeta[]
): void {
  if (!existsSync(dir)) return;
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return;
  }
  if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
    return;
  }

  const entries = readdirSync(realDir).sort();
  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith(".md")) continue;
    const fullPath = join(realDir, entry);
    let realTarget: string;
    try {
      realTarget = realpathSync(fullPath);
      if (!realTarget.startsWith(realRoot + sep)) {
        continue;
      }
      const st = statSync(realTarget);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    const stem = basename(entry, extname(entry));
    const cmdName = nameFn(stem);
    const dedupeKey = cmdName.toLowerCase();
    if (!cmdName || seen.has(dedupeKey)) continue;

    let raw: string;
    try {
      raw = readFileSync(realTarget, "utf-8");
    } catch {
      continue;
    }

    const parsed = parseCommandMarkdown(raw, cmdName);
    seen.add(dedupeKey);
    out.push({
      name: cmdName,
      description: parsed.description,
      argumentHint: parsed.argumentHint,
      family: parsed.family || defaultFamily || inferFamily(cmdName),
      relPath: `${relPrefix}/${entry}`,
      format: parsed.format,
      sha,
    });
  }
}

function inferFamily(name: string): string {
  const slug = grokCommandName(name);
  const idx = slug.indexOf("__");
  if (idx > 0) return slug.slice(0, idx);
  const dashIdx = slug.indexOf("-");
  if (dashIdx > 0) return slug.slice(0, dashIdx);
  return "";
}

export function loadCommandsFromSparseDir(
  repoDir: string,
  sha: string
): IndexedCommandMeta[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(repoDir);
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const out: IndexedCommandMeta[] = [];

  scanMarkdownDir(
    realRoot,
    join(repoDir, "cmds/pi"),
    "cmds/pi",
    (stem) => stem,
    "",
    sha,
    seen,
    out
  );

  scanMarkdownDir(
    realRoot,
    join(repoDir, "cmds/opencode/ospx"),
    "cmds/opencode/ospx",
    (stem) => (stem.startsWith("ospx__") ? stem : `ospx__${stem}`),
    "ospx",
    sha,
    seen,
    out
  );

  return out;
}

export function readCommandBody(repoDir: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath)) {
    throw new Error(`Invalid relative command path: ${relPath}`);
  }
  const root = resolve(repoDir);
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`Path traversal blocked: ${relPath}`);
  }
  if (target === root) {
    throw new Error(`Invalid command file path: ${relPath}`);
  }
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  if (!realTarget.startsWith(realRoot + sep)) {
    throw new Error(`Symlink escape blocked: ${relPath}`);
  }
  const raw = readFileSync(realTarget, "utf-8");
  return parseCommandMarkdown(raw, basename(relPath, extname(relPath))).body;
}
