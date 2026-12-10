import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Mcp, Plugin } from "@opencode/plugin";
import type { MemoirState } from "./state.js";
import type { MemoirLauncher } from "./store.js";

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
 * wrapper only when upstream fixes both defects and the installed Memoir and
 * `vendor/memoir` are fixed.
 */
export function compatScript(): string {
  return fileURLToPath(new URL("../memoir-mcp-compat.py", import.meta.url));
}

/**
 * Probe a `memoir-mcp` entry point on PATH.
 *
 * The integration harness replaces `memoir-mcp` with a shell shim that
 * re-executes the real server; it must keep control of the launch. The probe
 * reports the entry-point path and whether its shebang names an absolute
 * Python interpreter (the only signal that this is the real console script
 * owned by an installed Memoir). A non-Python shebang (or any other shim) is
 * used directly so the shim keeps control; a real entry point is ignored and
 * the launcher builds the command instead.
 */
async function probeMemoirMcp(): Promise<{ shim: boolean; path?: string }> {
  try {
    const located = await execFileAsync("/bin/sh", ["-c", "command -v memoir-mcp"], {
      encoding: "utf8",
    });
    const entryPoint = located.stdout.trim().split("\n")[0] ?? "";
    if (!entryPoint) return { shim: false };

    const head = (await readFile(entryPoint, "utf8")).split("\n", 1)[0] ?? "";
    const interpreter = head.replace(/^#!\s*/, "").split(/\s+/)[0] ?? "";
    // Only a Python interpreter marks the real entry point. Anything else,
    // including a shell shim that re-executes the real server, must keep
    // control of the launch.
    const shim = !/^\/.*\/python[0-9.]*$/.test(interpreter);
    return { shim, path: entryPoint };
  } catch {
    return { shim: false };
  }
}

/**
 * Run the compatibility wrapper inside the same uv environment as Memoir.
 *
 * The wrapper is a Python script that imports `memoir.mcp.server`, so it must
 * run with the uv-managed interpreter that owns the package. `uvx --from
 * <spec> python <wrapper>` resolves `python` from that ephemeral environment —
 * the same requirement string as the CLI and the plain MCP command, so the
 * server always runs the same Memoir version as everything else in this
 * plugin instance — and never touches the system Python or the uv cache
 * layout directly.
 *
 * The wrapper is gated to known-defective Memoir versions: with a version
 * pinned by the operator, or when the launcher reports an explicit
 * requirement, the wrapper applies; with the default (unpinned, latest)
 * requirement it also applies, because upstream still ships both defects —
 * `memoir-ai` latest is still 0.3.0 with the broken `memoir_checkout`. When
 * upstream fixes both defects, `apply()` in the wrapper becomes a no-op for
 * those builds (it only patches when the bug signature is present), so
 * running it unconditionally is safe; it stays the launch path until the
 * wrapper can be deleted outright.
 */
export function compatCommand(launcher: MemoirLauncher, storePath: string): string[] {
  if (launcher.kind === "none") {
    return ["memoir-mcp", "--store", storePath];
  }
  return [...launcher.command, "python", compatScript(), "--store", storePath];
}

/** Local MCP configuration for the project store. */
export async function memoirConfig(
  launcher: MemoirLauncher,
  storePath: string,
): Promise<Mcp.ServerConfig> {
  // A shell shim memoir-mcp (used by the integration harness) keeps control:
  // bypassing it would silently defeat the ambiguous-termination tests. Use the
  // shim's resolved path directly; never route it through uvx.
  const probe = await probeMemoirMcp();
  const command =
    probe.shim && probe.path
      ? [probe.path, "--store", storePath]
      : compatCommand(launcher, storePath);
  return {
    type: "local",
    command,
    cwd: storePath,
    environment: { MEMOIR_STORE: storePath },
    codemode: false,
    protocol: "legacy",
    disabled: false,
    // Cold uvx cache may need to download Memoir/Python; 2 minutes is a safe startup budget.
    timeout: { startup: 120_000 },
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
  const desired = await memoirConfig(state.launcher, state.storePath);
  await ctx.mcp.transform((editor) => {
    editor.set(MEMOIR_SERVER_NAME, desired);
    state.mcpReady = true;
    state.onReady?.();
  });
}
