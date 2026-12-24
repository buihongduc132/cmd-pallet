/**
 * cmd-pallet — MCP tool definitions and execution over FtsCommandIndex
 */

import { formatRead, runCmd } from "./format.ts";
import type { FtsCommandIndex } from "./fts-index.ts";
import type { ExternalCommand, IndexedCommandMeta } from "./types.ts";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "cmd_palette",
    description:
      "List, read, or run slash commands, prompts, and skills. Use 'list' to search, 'read' to inspect a command, 'run' to invoke one, 'help' for usage.",
    inputSchema: {
      type: "object",
      properties: {
        subaction: {
          type: "string",
          enum: ["list", "read", "run", "help"],
          description: "Action to perform",
        },
        query: { type: "string", description: "Fuzzy search query (for 'list')" },
        name: { type: "string", description: "Command/skill name (for 'read' and 'run')" },
        args: { type: "string", description: "Arguments to pass (for 'run')" },
      },
      required: ["subaction"],
    },
  },
  {
    name: "cmd_list",
    description: "List slash commands from the cmd-pallet catalog.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cmd_search",
    description: "Search cmd-pallet catalog by name, description, or body.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "cmd_get",
    description: "Load one cmd-pallet command body by name (READ).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
];

export function helpText(): string {
  return [
    "cmd_palette — LIST / READ / RUN over the shared cmd-pallet catalog.",
    "",
    "subaction=list  [query]        search (name×3, description×2, body×1)",
    "subaction=read  name=X         full command body + argument-hint",
    "subaction=run   name=X [args]  invoke /X args (interpolated)",
    "subaction=help",
    "",
    "Aliases: cmd_list, cmd_search, cmd_get.",
  ].join("\n");
}

function listText(cmds: IndexedCommandMeta[]): string {
  return cmds.map((c) => `${c.name}\t${c.description || ""}`).join("\n");
}

function toExternalCommand(
  cmd: IndexedCommandMeta & { body: string }
): ExternalCommand {
  return {
    name: cmd.name,
    description: cmd.description,
    argumentHint: cmd.argumentHint,
    content: cmd.body,
    source: {
      agent: "pi",
      scope: "global",
      filePath: cmd.relPath,
    },
  };
}

function readCmdText(index: FtsCommandIndex, rawName: unknown): ToolCallOutcome {
  if (typeof rawName !== "string") {
    return { kind: "ok", text: "Invalid command name: expected string", isError: true };
  }
  const clean = rawName.replace(/^\/+/, "").trim();
  if (!clean) {
    return { kind: "ok", text: "No command named ", isError: true };
  }
  const cmd = index.get(clean);
  if (!cmd) return { kind: "ok", text: `No command named ${clean}`, isError: true };
  return { kind: "ok", text: formatRead(toExternalCommand(cmd)) };
}

function runCmdText(
  index: FtsCommandIndex,
  rawName: unknown,
  rawArgs: unknown
): ToolCallOutcome {
  if (typeof rawName !== "string") {
    return { kind: "ok", text: "Invalid command name: expected string", isError: true };
  }
  if (rawArgs !== undefined && typeof rawArgs !== "string") {
    return { kind: "ok", text: "Invalid args: expected string", isError: true };
  }
  const clean = rawName.replace(/^\/+/, "").trim();
  if (!clean) {
    return { kind: "ok", text: "No command named ", isError: true };
  }
  const cmd = index.get(clean);
  if (!cmd) return { kind: "ok", text: `No command named ${clean}`, isError: true };
  const extra = typeof rawArgs === "string" ? rawArgs : "";
  const { invocation, output } = runCmd(toExternalCommand(cmd), extra);
  return { kind: "ok", text: `Invoked: ${invocation}\n\n# ${cmd.name}\n\n${output}` };
}

export type ToolCallOutcome =
  | { kind: "ok"; text: string; isError?: boolean }
  | { kind: "unknown_tool"; name: string };

export function executeMcpTool(
  index: FtsCommandIndex,
  toolName: string,
  args: Record<string, unknown> = {}
): ToolCallOutcome {
  if (toolName === "cmd_palette") {
    if (args.subaction !== undefined && typeof args.subaction !== "string") {
      return { kind: "ok", text: "Invalid subaction: expected string", isError: true };
    }
    const sub = typeof args.subaction === "string" ? args.subaction : "help";
    if (sub === "help") {
      return { kind: "ok", text: helpText() };
    }
    if (sub === "list") {
      if (args.query !== undefined && typeof args.query !== "string") {
        return { kind: "ok", text: "Invalid query: expected string", isError: true };
      }
      const q = typeof args.query === "string" ? args.query : "";
      const hits = q ? index.search(q, 50) : index.list();
      return { kind: "ok", text: listText(hits) || "No commands found." };
    }
    if (sub === "read") {
      if (typeof args.name !== "string" || !args.name.trim()) {
        return { kind: "ok", text: "Usage: /cmd read <name>", isError: true };
      }
      return readCmdText(index, args.name);
    }
    if (sub === "run") {
      if (typeof args.name !== "string" || !args.name.trim()) {
        return { kind: "ok", text: "Usage: /cmd run <name> [args]", isError: true };
      }
      return runCmdText(index, args.name, args.args);
    }
    return { kind: "ok", text: `unknown subaction: ${sub}\n\n${helpText()}`, isError: true };
  }

  if (toolName === "cmd_list") {
    return { kind: "ok", text: listText(index.list()) || "(empty)" };
  }

  if (toolName === "cmd_search") {
    if (args.query !== undefined && typeof args.query !== "string") {
      return { kind: "ok", text: "Invalid query: expected string", isError: true };
    }
    const query = typeof args.query === "string" ? args.query : "";
    const rawLimit = typeof args.limit === "number" ? args.limit : 50;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 50;
    const hits = index.search(query, limit);
    return { kind: "ok", text: listText(hits) || "no matches" };
  }

  if (toolName === "cmd_get") {
    return readCmdText(index, args.name);
  }

  return { kind: "unknown_tool", name: toolName };
}
