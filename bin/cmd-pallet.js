#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(__dirname, "../src");
const distDir = resolve(__dirname, "../dist");
const cliTs = resolve(srcDir, "cli.ts");
const distCli = resolve(distDir, "cli.js");

function hasFreshDist(dir = srcDir, relBase = "") {
  if (!existsSync(distCli)) return false;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const fullSrc = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!hasFreshDist(fullSrc, rel)) return false;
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

const hasStripTypes =
  process.execArgv.some((arg) => arg.includes("strip-types")) ||
  (process.env.NODE_OPTIONS && process.env.NODE_OPTIONS.includes("strip-types"));

if (hasFreshDist()) {
  const { runCli, drainAndExit, installEpipeHandlers } = await import("../dist/cli.js");
  installEpipeHandlers();
  const exitCode = await runCli(process.argv.slice(2));
  await drainAndExit(exitCode);
} else if (hasStripTypes) {
  const { runCli, drainAndExit, installEpipeHandlers } = await import("../src/cli.ts");
  installEpipeHandlers();
  const exitCode = await runCli(process.argv.slice(2));
  await drainAndExit(exitCode);
} else {
  const nodeOptions = `${process.env.NODE_OPTIONS || ""} --experimental-strip-types --no-warnings=ExperimentalWarning`.trim();
  const env = { ...process.env, NODE_OPTIONS: nodeOptions };
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", cliTs, ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env,
    }
  );
  const exitCode = res.status ?? 0;
  process.exitCode = exitCode;
  process.exit(exitCode);
}
