import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Plugin } from "@opencode/plugin";
import { confirmCheckout, ensureStore, resolveStore, runMemoir, slug } from "../../src/store.js";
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

describe("Memoir CLI invocation", () => {
  it("runs new and checkout with the expected arguments, cwd, and store", async () => {
    fake = await installFakeMemoir();
    const store = "/tmp/memoir-store-test";
    const result = await runMemoir(["--json", "new", store], "/tmp", store);
    assert.equal(result.code, 0);
    const output = await fake.calls();
    assert.ok(output.includes("--json"));
    assert.ok(output.includes("new"));
    assert.ok(output.includes(store));
    assert.ok(output.includes("store:/tmp/memoir-store-test"));
  });

  it("does not call memoir new for an already initialized store", async () => {
    fake = await installFakeMemoir();
    const store = await mkdtemp(join(tmpdir(), "memoir-existing-"));
    try {
      await mkdir(join(store, ".git"));
      const result = await ensureStore(store);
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
      const result = await ensureStore(store);
      assert.equal(result, store);
      const calls = await fake.calls();
      assert.deepEqual(calls.slice(0, 3), ["--json", "new", store]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns non-zero exit codes without retrying", async () => {
    fake = await installFakeMemoir();
    fake.setExit(5);
    const result = await runMemoir(["--json", "checkout", "-b", "feature"], "/tmp", "/tmp/store");
    assert.equal(result.code, 5);
    assert.deepEqual(await fake.calls(), [
      "--json",
      "checkout",
      "-b",
      "feature",
      "cwd:/tmp",
      "store:/tmp/store",
    ]);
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
