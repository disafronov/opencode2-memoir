import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "@opencode/plugin";

const execFileAsync = promisify(execFile);

/** Base Memoir requirement; the `[mcp]` extra provides `memoir-mcp`. */
const MEMOIR_PACKAGE = "memoir-ai[mcp]";

/**
 * Explicit Memoir version requirement, or undefined for the latest release.
 *
 * Pinning is deliberately left to the operator (`options.memoirVersion` or the
 * `MEMOIR_VERSION` environment variable); there is no default pin, so a fresh
 * install tracks the current upstream release.
 */
export type MemoirVersion = string | undefined;

/** How the plugin launches Memoir: uvx is preferred, uv is the fallback. */
export type MemoirLauncher =
  | { kind: "uvx"; spec: string; command: string[] }
  | { kind: "uv"; spec: string; command: string[] }
  | { kind: "none" };

/**
 * Resolve the Memoir requirement string for a version.
 *
 * `undefined` means the latest upstream release; a non-empty value is appended
 * verbatim, so both `==0.3.0` and `>=0.3,<0.4` are accepted.
 */
export function memoirSpec(version: MemoirVersion): string {
  const trimmed = version?.trim();
  return trimmed ? `${MEMOIR_PACKAGE}${trimmed}` : MEMOIR_PACKAGE;
}

/** Trim a plugin option or env value; empty values mean "unset". */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Read the explicit Memoir version from plugin options, then the environment. */
export function resolveMemoirVersion(ctx: Plugin.Context): MemoirVersion {
  return nonEmpty(ctx.options?.memoirVersion) ?? nonEmpty(process.env.MEMOIR_VERSION);
}

/** Probe whether an executable name resolves on PATH, without a shell. */
async function onPath(name: string): Promise<boolean> {
  try {
    await execFileAsync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Choose how to launch Memoir for this plugin instance.
 *
 * uvx is preferred; `uv tool run` covers older uv layouts that ship no uvx
 * shim. The same requirement string is used for every invocation in the
 * instance, so the CLI and the MCP server always resolve to the same Memoir
 * version. Nothing is pinned by default: `memoir-ai[mcp]` tracks the latest
 * upstream release, and an explicit version comes from `resolveMemoirVersion`.
 */
export async function resolveLauncher(version: MemoirVersion): Promise<MemoirLauncher> {
  const spec = memoirSpec(version);
  if (await onPath("uvx")) {
    return { kind: "uvx", spec, command: ["uvx", "--from", spec] };
  }
  if (await onPath("uv")) {
    return { kind: "uv", spec, command: ["uv", "tool", "run", "--from", spec] };
  }
  return { kind: "none" };
}

/** Human-readable launch prefix for error messages and logs. */
export function launchPrefix(launcher: MemoirLauncher): string {
  return launcher.kind === "none" ? "unavailable (no uvx/uv)" : launcher.command.join(" ");
}

/**
 * Argv (without arguments) for a Memoir entry point under this launcher.
 *
 * The result is a plain argv array, never a shell string: the caller passes it
 * to `execFile` or to the MCP server configuration, so arguments reach the
 * process without shell interpolation.
 */
export function memoirArgv(launcher: MemoirLauncher, entryPoint: string): string[] {
  if (launcher.kind === "none") return [entryPoint];
  return [...launcher.command, entryPoint];
}

/**
 * Resolve a path through symlinks, falling back to the input on failure. */
export function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Turn an absolute project path into a stable filesystem-safe store name. */
export function slug(path: string): string {
  return path.replace(/[/.]/g, "-");
}

/** Resolve the project store from options, env, or the canonical project path. */
export function resolveStore(ctx: Plugin.Context): string {
  const option = ctx.options?.store;
  const override = typeof option === "string" && option.trim() ? option.trim() : undefined;
  const env = process.env.MEMOIR_STORE?.trim() || undefined;
  const canonical = safeRealpath(ctx.location.project.canonical);
  const storePath = resolve(
    override ?? env ?? join(homedir(), ".memoir", slug(safeRealpath(canonical))),
  );
  return storePath;
}

export type CliResult = {
  code: number;
  stdout: string;
  stderr: string;
};

/** Run the Memoir CLI without a shell and without an adapter timeout. */
export async function runMemoir(
  launcher: MemoirLauncher,
  args: string[],
  cwd: string,
  storePath?: string,
): Promise<CliResult> {
  if (launcher.kind === "none") {
    return {
      code: 1,
      stdout: "",
      stderr:
        "uvx not found and uv not found; install uv (https://docs.astral.sh/uv/getting-started/installation/) " +
        `to run Memoir via ${memoirSpec(undefined)}`,
    };
  }

  const env = storePath ? { ...process.env, MEMOIR_STORE: storePath } : process.env;
  const argv = memoirArgv(launcher, "memoir");
  try {
    const result = await execFileAsync(argv[0], [...argv.slice(1), ...args], {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    const value = error as {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      code: typeof value.code === "number" ? value.code : 1,
      stdout: value.stdout?.toString() ?? "",
      stderr: value.stderr?.toString() ?? value.message ?? String(error),
    };
  }
}

/**
 * Create the store idempotently. The store already lives at the configured path.
 *
 * The first call on a cold uv cache downloads Memoir; that is the only store
 * initialization step, and it happens before any MCP registration, so a slow
 * first download never interrupts an already-started server. Subsequent runs
 * reuse the uv cache and do not call `new` again.
 */
export async function ensureStore(launcher: MemoirLauncher, storePath: string): Promise<string> {
  // Memoir's own MCP server treats an existing .git directory as an already
  // initialized store. `memoir new` refuses a store with commits, so do not
  // call it again on restart or on a reused store override.
  if (existsSync(join(storePath, ".git"))) return safeRealpath(storePath);
  // The spawn cwd and the store parent may not exist on a fresh machine.
  await mkdir(dirname(storePath), { recursive: true });
  const created = await runMemoir(launcher, ["--json", "new", storePath], dirname(storePath));
  if (created.code !== 0) {
    throw new Error(
      `${launchPrefix(launcher)} memoir --json new ${storePath} failed (${created.code}): ${
        created.stderr || created.stdout
      }`,
    );
  }
  return safeRealpath(storePath);
}

/** Switch/create the Memoir branch from the current store HEAD. */
export async function checkoutBranch(
  launcher: MemoirLauncher,
  storePath: string,
  branch: string,
): Promise<CliResult> {
  return runMemoir(launcher, ["--json", "checkout", "-b", branch], storePath, storePath);
}

/** Outcome of verifying that a checkout landed on the requested branch. */
export type CheckoutConfirmation = { ok: true } | { ok: false; reason: string };

/** First non-empty line of command output, for one-line log messages. */
function firstLine(text: string): string {
  const line = text.split("\n").find((value) => value.trim().length > 0);
  return (line ?? "").trim();
}

/**
 * Verify a checkout against the JSON document printed by `memoir --json`.
 *
 * A zero exit code is not enough: the store may land on a different branch
 * than the one the caller needs, so the reported branch is checked as well.
 */
export function confirmCheckout(result: CliResult, branch: string): CheckoutConfirmation {
  const detail = firstLine(result.stderr) || firstLine(result.stdout) || "no output";

  if (result.code !== 0) {
    return { ok: false, reason: `exit ${result.code}: ${detail}` };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return { ok: false, reason: `unreadable checkout output: ${detail}` };
  }

  if (typeof payload !== "object" || payload === null) {
    return { ok: false, reason: `unreadable checkout output: ${detail}` };
  }

  const value = payload as { success?: unknown; current_branch?: unknown; error?: unknown };
  if (value.success !== true) {
    const error = typeof value.error === "string" && value.error ? value.error : detail;
    return { ok: false, reason: `memoir reported failure: ${error}` };
  }

  if (value.current_branch !== branch) {
    const current = typeof value.current_branch === "string" ? value.current_branch : "unknown";
    return { ok: false, reason: `checked out ${current}, expected ${branch}` };
  }

  return { ok: true };
}
