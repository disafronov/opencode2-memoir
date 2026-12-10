import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Plugin } from "@opencode/plugin";
import {
  confirmCheckout,
  ensureStore,
  launchPrefix,
  type MemoirLauncher,
  memoirSpec,
  resolveLauncher,
  resolveMemoirVersion,
  resolveStore,
  runMemoir,
  slug,
} from "../../src/store.js";
import { type FakeMemoir, installFakeMemoir } from "./fake-cli.js";

let fake: FakeMemoir | undefined;
afterEach(async () => {
  await fake?.restore();
  fake = undefined;
});

function ctxFor(canonical: string, options: Record<string, unknown> = {}): Plugin.Context {
  return {
    location: { directory: canonical, project: { canonical, directory: canonical, id: "p" } },
    options,
  } as unknown as Plugin.Context;
}

/** Resolve the launcher from the fixture's PATH (no real uv invocation). */
async function launcher(version?: string): Promise<MemoirLauncher> {
  return await resolveLauncher(version);
}

describe("store identity", () => {
  it("slug replaces only slash and dot", () => {
    assert.equal(slug("/home/me/.memoir"), "-home-me--memoir");
  });

  it("option override wins over env", async () => {
    const previous = process.env.MEMOIR_STORE;
    process.env.MEMOIR_STORE = "/tmp/from-env";
    try {
      const storePath = resolveStore(ctxFor("/tmp/project", { store: "/tmp/from-option" }));
      assert.equal(storePath, "/tmp/from-option");
    } finally {
      if (previous === undefined) delete process.env.MEMOIR_STORE;
      else process.env.MEMOIR_STORE = previous;
    }
  });

  it("env wins over project fallback", async () => {
    const previous = process.env.MEMOIR_STORE;
    process.env.MEMOIR_STORE = "/tmp/from-env";
    try {
      assert.equal(resolveStore(ctxFor("/tmp/project")), "/tmp/from-env");
    } finally {
      if (previous === undefined) delete process.env.MEMOIR_STORE;
      else process.env.MEMOIR_STORE = previous;
    }
  });

  it("fallback uses the canonical project path", async () => {
    const previous = process.env.MEMOIR_STORE;
    delete process.env.MEMOIR_STORE;
    try {
      const canonical = await mkdtemp(join(tmpdir(), "memoir-canonical-"));
      try {
        const storePath = resolveStore(ctxFor(canonical));
        assert.match(storePath, /\.memoir[/\\]/);
        assert.ok(storePath.includes(slug(canonical)));
      } finally {
        await rm(canonical, { recursive: true, force: true });
      }
    } finally {
      if (previous !== undefined) process.env.MEMOIR_STORE = previous;
    }
  });
});

describe("uv launch resolution", () => {
  it("uses the unpinned memoir-ai[mcp] requirement by default", () => {
    assert.equal(memoirSpec(undefined), "memoir-ai[mcp]");
    assert.equal(memoirSpec(""), "memoir-ai[mcp]");
  });

  it("appends an explicit version verbatim", () => {
    assert.equal(memoirSpec("==0.3.0"), "memoir-ai[mcp]==0.3.0");
    assert.equal(memoirSpec(">=0.3,<0.4"), "memoir-ai[mcp]>=0.3,<0.4");
  });

  it("reads the version from plugin options before the environment", () => {
    const previous = process.env.MEMOIR_VERSION;
    process.env.MEMOIR_VERSION = "==0.3.0";
    try {
      assert.equal(resolveMemoirVersion(ctxFor("/tmp/project")), "==0.3.0");
      assert.equal(
        resolveMemoirVersion(ctxFor("/tmp/project", { memoirVersion: "==0.2.9" })),
        "==0.2.9",
      );
      assert.equal(
        resolveMemoirVersion(ctxFor("/tmp/project", { memoirVersion: "  " })),
        "==0.3.0",
      );
    } finally {
      if (previous === undefined) delete process.env.MEMOIR_VERSION;
      else process.env.MEMOIR_VERSION = previous;
    }
  });

  it("prefers uvx, then falls back to uv tool run, then reports none", async () => {
    fake = await installFakeMemoir();
    assert.deepEqual(await launcher(), {
      kind: "uvx",
      spec: "memoir-ai[mcp]",
      command: ["uvx", "--from", "memoir-ai[mcp]"],
    });
    await fake.restore();
    fake = await installFakeMemoir({ uvx: false });
    assert.deepEqual(await launcher(), {
      kind: "uv",
      spec: "memoir-ai[mcp]",
      command: ["uv", "tool", "run", "--from", "memoir-ai[mcp]"],
    });
    await fake.restore();
    fake = await installFakeMemoir({ uvx: false, uv: false });
    assert.deepEqual(await launcher(), { kind: "none" });
    assert.match(launchPrefix({ kind: "none" }), /uvx/);
  });
});

describe("Memoir CLI invocation", () => {
  it("runs new and checkout via uvx with the expected arguments, cwd, and store", async () => {
    fake = await installFakeMemoir();
    const active = await launcher();
    const store = "/tmp/memoir-store-test";
    const result = await runMemoir(active, ["--json", "new", store], "/tmp", store);
    assert.equal(result.code, 0);
    const calls = await fake.calls();
    for (const expected of [
      "spec:memoir-ai[mcp]",
      "entry:memoir",
      "--json",
      "new",
      store,
      "cwd:/tmp",
      "store:/tmp/memoir-store-test",
    ]) {
      assert.ok(calls.includes(expected), `missing ${expected} in ${calls.join(", ")}`);
    }
  });

  it("works when uvx is absent and uv tool run is available", async () => {
    fake = await installFakeMemoir({ uvx: false });
    const active = await launcher();
    const result = await runMemoir(
      active,
      ["--json", "checkout", "-b", "feature"],
      "/tmp",
      "/tmp/store",
    );
    assert.equal(result.code, 0);
    const calls = await fake.calls();
    assert.ok(calls.includes("spec:memoir-ai[mcp]"));
    assert.ok(calls.includes("entry:memoir"));
    assert.ok(calls.includes("feature"));
  });

  it("reports a missing uvx and uv as an actionable failure", async () => {
    fake = await installFakeMemoir({ uvx: false, uv: false });
    const active = await launcher();
    const result = await runMemoir(active, ["--json", "status"], "/tmp");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /uvx not found and uv not found/);
    assert.deepEqual(await fake.calls(), []);
  });

  it("passes an explicitly pinned version to uvx", async () => {
    fake = await installFakeMemoir();
    const active = await launcher("==0.3.0");
    await runMemoir(active, ["--json", "status"], "/tmp");
    assert.deepEqual(await fake.specs(), ["memoir-ai[mcp]==0.3.0"]);
  });

  it("does not call memoir new for an already initialized store", async () => {
    fake = await installFakeMemoir();
    const store = await mkdtemp(join(tmpdir(), "memoir-existing-"));
    try {
      await mkdir(join(store, ".git"), { recursive: true });
      const result = await ensureStore(await launcher(), store);
      assert.equal(result, store);
      assert.deepEqual(await fake.calls(), []);
    } finally {
      await rm(store, { recursive: true, force: true });
    }
  });

  it("creates missing parent directories before initializing a new store", async () => {
    fake = await installFakeMemoir();
    const root = await mkdtemp(join(tmpdir(), "memoir-missing-parent-"));
    const store = join(root, "nested", "deeper", "store");
    try {
      const result = await ensureStore(await launcher(), store);
      assert.equal(result, store);
      const calls = await fake.calls();
      assert.deepEqual(calls.slice(2, 5), ["--json", "new", store]);
      assert.ok(calls.includes(`cwd:${join(root, "nested", "deeper")}`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns non-zero exit codes without retrying", async () => {
    fake = await installFakeMemoir();
    fake.setExit(5);
    const result = await runMemoir(
      await launcher(),
      ["--json", "checkout", "-b", "feature"],
      "/tmp",
      "/tmp/store",
    );
    assert.equal(result.code, 5);
    const calls = await fake.calls();
    assert.deepEqual(calls.slice(2, 6), ["--json", "checkout", "-b", "feature"]);
  });
});

describe("checkout confirmation", () => {
  const output = (payload: Record<string, unknown>): string => `${JSON.stringify(payload)}\n`;

  it("accepts a successful checkout on the requested branch", () => {
    const result = {
      code: 0,
      stdout: output({ success: true, current_branch: "feature", error: null }),
      stderr: "",
    };
    assert.deepEqual(confirmCheckout(result, "feature"), { ok: true });
  });

  it("rejects a successful exit on a different branch", () => {
    const result = {
      code: 0,
      stdout: output({ success: true, current_branch: "main", error: null }),
      stderr: "",
    };
    const confirmation = confirmCheckout(result, "feature");
    assert.equal(confirmation.ok, false);
    assert.match(confirmation.ok ? "" : confirmation.reason, /main.*feature/);
  });

  it("reports the stderr of a failed checkout", () => {
    const result = { code: 2, stdout: "", stderr: "Branch or commit 'feature' not found" };
    const confirmation = confirmCheckout(result, "feature");
    assert.equal(confirmation.ok, false);
    assert.match(confirmation.ok ? "" : confirmation.reason, /not found/);
  });

  it("rejects a checkout whose output cannot be parsed", () => {
    const result = { code: 0, stdout: "Switched to feature\n", stderr: "" };
    assert.equal(confirmCheckout(result, "feature").ok, false);
  });

  it("reports the memoir error of an unsuccessful result", () => {
    const result = {
      code: 0,
      stdout: output({ success: false, current_branch: "", error: "branch is locked" }),
      stderr: "",
    };
    const confirmation = confirmCheckout(result, "feature");
    assert.equal(confirmation.ok, false);
    assert.match(confirmation.ok ? "" : confirmation.reason, /branch is locked/);
  });
});
