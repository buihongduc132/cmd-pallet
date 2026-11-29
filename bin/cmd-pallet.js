#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(__dirname, "../src");
const cliTs = resolve(srcDir, "cli.ts");
const distCli = resolve(__dirname, "../dist/cli.js");

function hasFreshDist() {
  if (!existsSync(distCli)) return false;
  try {
    const distMtime = statSync(distCli).mtimeMs;
    for (const entry of readdirSync(srcDir)) {
      if (entry.endsWith(".ts") && statSync(join(srcDir, entry)).mtimeMs > distMtime) {
        return false;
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
