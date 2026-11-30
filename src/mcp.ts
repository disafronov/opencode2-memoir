import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Mcp, Plugin } from "@opencode/plugin";
import type { MemoirState } from "./state.js";

const execFileAsync = promisify(execFile);

/** Fixed MCP server name; the plugin is the authoritative owner of `memoir`. */
export const MEMOIR_SERVER_NAME = "memoir";

/** Effective OpenCode tool prefix for the `memoir` namespace. */
export const MEMOIR_TOOL_PREFIX = `${MEMOIR_SERVER_NAME}_`;

/**
 * Absolute path of the packaged MCP compatibility wrapper.
 *
 * Memoir 0.2.9's `memoir_checkout` tool is broken in two ways at once (a wrong
 * `create` keyword and non-existent result attributes), so MCP cannot create a
 * branch. `memoir-mcp-compat.py` replaces that helper and then starts the
 * unmodified server; it documents both defects in its own header. Remove this
 * wrapper only when the installed Memoir and `vendor/memoir` are fixed.
 */
function compatScript(): string {
  return fileURLToPath(new URL("../memoir-mcp-compat.py", import.meta.url));
}

/** The installed entry point, used whenever the wrapper cannot be resolved. */
function plainCommand(storePath: string): string[] {
  return ["memoir-mcp", "--store", storePath];
}

/**
 * Run the wrapper under the interpreter that owns the Memoir installation.
 *
 * The wrapper is a Python script and must import the installed `memoir`
 * package, so the interpreter is taken from the `memoir-mcp` entry point
 * shebang instead of the ambient `python3`. Anything unexpected falls back to
 * the plain entry point: a server without checkout is still useful.
 */
async function compatCommand(storePath: string): Promise<string[]> {
  const located = await execFileAsync("/bin/sh", ["-c", "command -v memoir-mcp"], {
    encoding: "utf8",
  });
  const entryPoint = located.stdout.trim().split("\n")[0] ?? "";
  if (!entryPoint) return plainCommand(storePath);

  const head = (await readFile(entryPoint, "utf8")).split("\n", 1)[0] ?? "";
  const interpreter = head.replace(/^#!\s*/, "").split(/\s+/)[0] ?? "";
  // Only a Python interpreter can run the wrapper. Anything else, including a
  // shell shim that re-executes the real server, must keep control: the
  // integration harness replaces memoir-mcp exactly that way.
  if (!/^\/.*\/python[0-9.]*$/.test(interpreter)) return plainCommand(storePath);

  return [interpreter, compatScript(), "--store", storePath];
}

/** Local MCP configuration for the project store. */
export async function memoirConfig(storePath: string): Promise<Mcp.ServerConfig> {
  let command = plainCommand(storePath);
  try {
    command = await compatCommand(storePath);
  } catch {
    // Keep the plain entry point when the wrapper cannot be resolved.
  }
  return {
    type: "local",
    command,
    cwd: storePath,
    environment: { MEMOIR_STORE: storePath },
    codemode: false,
    protocol: "legacy",
    disabled: false,
  };
}

/** Capture-agent permission rules, ordered for OpenCode's last-match semantics. */
export function permissionRules(): Array<{
  action: string;
  resource: string;
  effect: "allow" | "deny";
}> {
  return [
    { action: "*", resource: "*", effect: "deny" },
    { action: "doom_loop", resource: "*", effect: "allow" },
    { action: `${MEMOIR_TOOL_PREFIX}*`, resource: "*", effect: "allow" },
    { action: `${MEMOIR_TOOL_PREFIX}*memoir_forget`, resource: "*", effect: "deny" },
    { action: `${MEMOIR_TOOL_PREFIX}*memoir_checkout`, resource: "*", effect: "deny" },
  ];
}

/**
 * Register the adapter's local MCP server as the authoritative `memoir` owner.
 *
 * The callback is re-applied on every transform, including reloads: it always
 * sets `memoir` unconditionally, overriding any user-defined entry in memory,
 * never modifying user configuration files, and never touching other servers.
 */
export async function registerMemoirMcp(ctx: Plugin.Context, state: MemoirState): Promise<void> {
  const desired = await memoirConfig(state.storePath);
  await ctx.mcp.transform((editor) => {
    editor.set(MEMOIR_SERVER_NAME, desired);
    state.mcpReady = true;
    state.onReady?.();
  });
}
