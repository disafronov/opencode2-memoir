// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion is intentional in this fixture
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Which uv tools the fixture puts on PATH. */
export type FakeMemoirOptions = {
  uvx?: boolean;
  uv?: boolean;
};

export type FakeMemoir = {
  dir: string;
  log: string;
  restore: () => Promise<void>;
  setExit: (code: number) => void;
  setSleep: (seconds: number) => void;
  /** Recorded log lines from every fake invocation. */
  calls: () => Promise<string[]>;
  /** Recorded `--from` requirement strings, in launch order. */
  specs: () => Promise<string[]>;
};

/**
 * Shared body of the fake launchers.
 *
 * Both `uvx --from SPEC ENTRY ARGS...` and
 * `uv tool run --from SPEC ENTRY ARGS...` reach this body with the launcher's
 * own arguments already consumed, so the fake behaves exactly like the real
 * command from the plugin's point of view. It logs the requirement string, the
 * entry point, and every forwarded argument, which is what the tests assert.
 */
const BODY = [
  'printf "entry:%s\\n" "$MEMOIR_FAKE_ENTRY" >> "$MEMOIR_FAKE_LOG"',
  'printf "%s\\n" "$@" >> "$MEMOIR_FAKE_LOG"',
  'printf "cwd:%s\\n" "$PWD" >> "$MEMOIR_FAKE_LOG"',
  'printf "store:%s\\n" "${MEMOIR_STORE:-}" >> "$MEMOIR_FAKE_LOG"',
  'if [ "$MEMOIR_FAKE_ENTRY" != "memoir" ]; then exit 0; fi',
  'if [ -n "${MEMOIR_FAKE_SLEEP:-}" ]; then sleep "$MEMOIR_FAKE_SLEEP"; fi',
  // Mirror the real `memoir --json checkout -b <branch>` document so the
  // adapter can confirm the branch it asked for.
  'if [ "$2" = "checkout" ]; then',
  "  for branch do :; done",
  '  printf \'{"success": true, "target": "%s", "current_branch": "%s", "message": "", "error": null}\\n\' "$branch" "$branch"',
  "fi",
  'exit "${MEMOIR_FAKE_EXIT:-0}"',
  "",
].join("\n");

/** A fake `uvx` that consumes `--from SPEC ENTRY` and runs BODY. */
function uvxScript(): string {
  return [
    "#!/bin/sh",
    'if [ "$1" != "--from" ]; then echo "unexpected uvx invocation: $*" >&2; exit 64; fi',
    'printf "spec:%s\\n" "$2" >> "$MEMOIR_FAKE_LOG"',
    'MEMOIR_FAKE_ENTRY="$3"',
    "shift 3",
    BODY,
    "",
  ].join("\n");
}

/** A fake `uv` that consumes `tool run --from SPEC ENTRY` and runs BODY. */
function uvScript(): string {
  return [
    "#!/bin/sh",
    'if [ "$1" != "tool" ] || [ "$2" != "run" ] || [ "$3" != "--from" ]; then',
    '  echo "unexpected uv invocation: $*" >&2; exit 64;',
    "fi",
    'printf "spec:%s\\n" "$4" >> "$MEMOIR_FAKE_LOG"',
    'MEMOIR_FAKE_ENTRY="$5"',
    "shift 5",
    BODY,
    "",
  ].join("\n");
}

/**
 * Install disposable `uvx`/`uv` executables at the front of PATH.
 *
 * The plugin launches Memoir itself, so the fixture stands in for the uv tool
 * chain rather than for a preinstalled `memoir` binary: unit tests exercise the
 * real argv construction and the real spawn path without downloading Memoir.
 */
export async function installFakeMemoir(options: FakeMemoirOptions = {}): Promise<FakeMemoir> {
  const dir = await mkdtemp(join(tmpdir(), "memoir-fake-"));
  const log = join(dir, "calls.log");
  if (options.uvx !== false) {
    await writeFile(join(dir, "uvx"), uvxScript());
    await chmod(join(dir, "uvx"), 0o755);
  }
  if (options.uv !== false) {
    await writeFile(join(dir, "uv"), uvScript());
    await chmod(join(dir, "uv"), 0o755);
  }

  const previous = {
    PATH: process.env.PATH,
    MEMOIR_FAKE_LOG: process.env.MEMOIR_FAKE_LOG,
    MEMOIR_FAKE_EXIT: process.env.MEMOIR_FAKE_EXIT,
    MEMOIR_FAKE_SLEEP: process.env.MEMOIR_FAKE_SLEEP,
  };

  // When a tool is "absent", hide real binaries too (the host may have uv/uvx).
  const basePath = (previous.PATH ?? "").split(":").filter(Boolean);
  const hidden = new Set<string>();
  if (options.uvx === false) hidden.add("uvx");
  if (options.uv === false) hidden.add("uv");
  const filtered = hidden.size
    ? basePath.filter((entry) => {
        for (const name of hidden) {
          try {
            // A matching executable in this PATH entry would make the tool "present".
            const candidate = join(entry, name);
            // Keep the entry unless it actually provides the hidden tool.
            if (existsSync(candidate)) return false;
          } catch {
            // ignore
          }
        }
        return true;
      })
    : basePath;

  process.env.PATH = [dir, ...filtered].join(":");
  process.env.MEMOIR_FAKE_LOG = log;
  process.env.MEMOIR_FAKE_EXIT = "0";

  const read = async (): Promise<string[]> => {
    try {
      return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };

  return {
    dir,
    log,
    restore: async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    },
    setExit: (code: number) => {
      process.env.MEMOIR_FAKE_EXIT = String(code);
    },
    setSleep: (seconds: number) => {
      process.env.MEMOIR_FAKE_SLEEP = String(seconds);
    },
    calls: read,
    specs: async () =>
      (await read())
        .filter((line) => line.startsWith("spec:"))
        .map((line) => line.slice("spec:".length)),
  };
}
