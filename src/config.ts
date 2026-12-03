/**
 * cmd-pallet — 2-level configuration schema & loader (remote + local fallback)
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RemoteConfig {
  enabled: boolean;
  url: string;
  healthPath: string;
  timeoutMs: number;
  failureThreshold: number;
  recoveryProbeIntervalMs: number;
}

export interface LocalConfig {
  enabled: boolean;
  mode: "lazy-inprocess";
  repoUrl: string;
  branch: string;
  sparsePaths: string[];
  cacheDir: string;
  syncIntervalSeconds: number;
  includeLocalOverrides: boolean;
}

export interface GatewayConfig {
  host: string;
  port: number;
}

export interface TwoLevelConfig {
  version: number;
  remote: RemoteConfig;
  local: LocalConfig;
  gateway: GatewayConfig;
}

export const DEFAULT_TWO_LEVEL_CONFIG: TwoLevelConfig = {
  version: 1,
  remote: {
    enabled: true,
    url: "http://cmd-pallet.service.consul:8766/mcp",
    healthPath: "/healthz",
    timeoutMs: 1200,
    failureThreshold: 2,
    recoveryProbeIntervalMs: 15000,
  },
  local: {
    enabled: true,
    mode: "lazy-inprocess",
    repoUrl: "https://github.com/buihongduc132/cli-agent-cmd.git",
    branch: "main",
    sparsePaths: ["cmds/pi", "cmd-family", "cmds/opencode/ospx"],
    cacheDir: "~/.cache/cmd-pallet",
    syncIntervalSeconds: 180,
    includeLocalOverrides: false,
  },
  gateway: {
    host: "127.0.0.1",
    port: 8767,
  },
};

export function expandHomePath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function normalizeGatewayMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, "");
    u.pathname = cleanPath.endsWith("/mcp") ? cleanPath : `${cleanPath}/mcp`;
    return u.toString();
  } catch {
    const clean = trimmed.replace(/\/+$/, "");
    return clean.endsWith("/mcp") ? clean : `${clean}/mcp`;
  }
}

function cloneDefaultConfig(): TwoLevelConfig {
  return {
    version: DEFAULT_TWO_LEVEL_CONFIG.version,
    remote: { ...DEFAULT_TWO_LEVEL_CONFIG.remote },
    local: {
      ...DEFAULT_TWO_LEVEL_CONFIG.local,
      sparsePaths: [...DEFAULT_TWO_LEVEL_CONFIG.local.sparsePaths],
    },
    gateway: { ...DEFAULT_TWO_LEVEL_CONFIG.gateway },
  };
}

export function loadTwoLevelConfig(
  env: Record<string, string | undefined> = process.env,
  explicitPath?: string
): TwoLevelConfig {
  const cfg = cloneDefaultConfig();
  const configPath =
    explicitPath ||
    env.CMD_PALLET_CONFIG ||
    join(homedir(), ".config", "cmd-pallet", "config.json");

  if (configPath && existsSync(configPath)) {
    const raw = JSON.parse(readFileSync(configPath, "utf-8")) as Partial<TwoLevelConfig>;
    if (typeof raw.version === "number") cfg.version = raw.version;
    if (raw.remote && typeof raw.remote === "object") {
      cfg.remote = { ...cfg.remote, ...raw.remote };
    }
    if (raw.local && typeof raw.local === "object") {
      cfg.local = {
        ...cfg.local,
        ...raw.local,
        sparsePaths: Array.isArray(raw.local.sparsePaths)
          ? [...raw.local.sparsePaths]
          : cfg.local.sparsePaths,
      };
    }
    if (raw.gateway && typeof raw.gateway === "object") {
      cfg.gateway = { ...cfg.gateway, ...raw.gateway };
    }
  }

  if (env.CMD_PALLET_REMOTE_URL) {
    cfg.remote.url = env.CMD_PALLET_REMOTE_URL;
  }
  cfg.remote.url = normalizeGatewayMcpUrl(cfg.remote.url);
  if (env.CMD_PALLET_GATEWAY_PORT) {
    const p = Number(env.CMD_PALLET_GATEWAY_PORT);
    if (Number.isInteger(p) && p >= 0 && p <= 65535) {
      cfg.gateway.port = p;
    }
  }
  if (env.CMD_PALLET_CACHE_DIR) {
    cfg.local.cacheDir = env.CMD_PALLET_CACHE_DIR;
  }

  cfg.local.cacheDir = expandHomePath(cfg.local.cacheDir);
  return cfg;
}
