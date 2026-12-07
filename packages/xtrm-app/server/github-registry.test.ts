// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutRoots, defaultRegistryPath, loadRegistry, normaliseSlug, seedRepos, slugFromRemoteUrl } from "./github-registry.ts";

// The registry replaced Console v1's SQLite `github_repos` table. It is an operator config file:
// repositories only, no token, no path, no cache. These tests pin the file contract and the seed
// join, because a wrong slug becomes a wrong GitHub read rather than an error.

const dir = () => mkdtempSync(join(tmpdir(), "github-registry-"));
const write = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
};

describe("registry file contract", () => {
  it("resolves its path from XTRM_GITHUB_REPOS, then ~/.config/xtrm/github-repos.json", () => {
    expect(defaultRegistryPath({ XTRM_GITHUB_REPOS: "/tmp/elsewhere.json" })).toBe("/tmp/elsewhere.json");
    expect(defaultRegistryPath({})).toMatch(/\.config\/xtrm\/github-repos\.json$/);
  });

  it("accepts both file shapes, normalises case, and collapses duplicates", () => {
    const plain = write(join(dir(), "repos.json"), ["Xtrm-Dev/XTRM", "xtrm-dev/core", "xtrm-dev/xtrm"]);
    expect(loadRegistry(plain)).toMatchObject({ repos: ["xtrm-dev/xtrm", "xtrm-dev/core"], source: "explicit", error: null });

    const wrapped = write(join(dir(), "repos.json"), { repos: ["owner/name"] });
    expect(loadRegistry(wrapped).repos).toEqual(["owner/name"]);
  });

  it("an absent file is an empty registry, not an error", () => {
    const missing = join(dir(), "absent.json");
    expect(loadRegistry(missing)).toEqual({ repos: [], path: missing, source: "none", error: null });
  });

  it("a malformed file yields no repositories and names the file", () => {
    const bad = write(join(dir(), "repos.json"), "{not json");
    const registry = loadRegistry(bad);
    expect(registry.repos).toEqual([]);
    expect(registry.error).toContain(bad);

    const wrongShape = write(join(dir(), "shape.json"), { trackedRepos: ["owner/name"] });
    expect(loadRegistry(wrongShape).error).toContain("owner/name");
    expect(loadRegistry(wrongShape).repos).toEqual([]);
  });

  it("guards the owner/name shape and drops entries that are not repository slugs", () => {
    expect(normaliseSlug("xtrm-dev/xtrm")).toBe("xtrm-dev/xtrm");
    expect(normaliseSlug(" XTRM-Dev/XTRM ")).toBe("xtrm-dev/xtrm");
    for (const bad of [null, "", "xtrm-dev", "xtrm-dev/", "/xtrm", "a/b/c", "a b/c", "../../etc/passwd", 42]) {
      expect(normaliseSlug(bad)).toBeNull();
    }
    const file = write(join(dir(), "repos.json"), ["owner/name", "", "owner", 7, "a b/c"]);
    expect(loadRegistry(file).repos).toEqual(["owner/name"]);
  });
});

describe("remote URLs", () => {
  it("reads owner/name from every remote form git emits", () => {
    expect(slugFromRemoteUrl("git@github.com:xtrm-dev/xtrm.git")).toBe("xtrm-dev/xtrm");
    expect(slugFromRemoteUrl("https://github.com/xtrm-dev/core")).toBe("xtrm-dev/core");
    expect(slugFromRemoteUrl("https://github.com/xtrm-dev/core.git")).toBe("xtrm-dev/core");
    expect(slugFromRemoteUrl("ssh://git@github.com/xtrm-dev/xtrm.git")).toBe("xtrm-dev/xtrm");
    for (const bad of [null, undefined, "", "not a url", "git@github.com:xtrm-dev.git"]) expect(slugFromRemoteUrl(bad)).toBeNull();
  });
});

describe("seed from sb project links", () => {
  it("reads the checkout roots out of the sb envelope and keeps its order", () => {
    const envelope = JSON.stringify({ schema: "substrate-cli/v1", ok: true, data: { links: [{ gitRoot: "/a" }, { gitRoot: "" }, { gitRoot: "/b" }] } });
    expect(checkoutRoots(envelope)).toEqual(["/a", "/b"]);
    expect(checkoutRoots("not json")).toEqual([]);
    expect(checkoutRoots(JSON.stringify({ ok: false, error: "nope" }))).toEqual([]);
  });

  it("joins each checkout to its origin remote, once per repository", async () => {
    const envelope = JSON.stringify({ ok: true, data: { links: [{ gitRoot: "/a" }, { gitRoot: "/b" }, { gitRoot: "/c" }, { gitRoot: "/d" }] } });
    const remotes = new Map<string, string | null>([
      ["/a", "git@github.com:xtrm-dev/xtrm.git"],
      ["/b", "https://github.com/xtrm-dev/xtrm"],
      ["/c", "https://github.com/xtrm-dev/core"],
      ["/d", null],
    ]);
    const repos = await seedRepos({
      runLinks: () => Promise.resolve(envelope),
      readRemote: (root) => Promise.resolve(remotes.get(root) ?? null),
    });
    expect(repos).toEqual(["xtrm-dev/xtrm", "xtrm-dev/core"]);
  });

  it("a seed run with no linked checkout writes nothing", async () => {
    expect(await seedRepos({ runLinks: () => Promise.resolve(JSON.stringify({ ok: true, data: { links: [] } })) })).toEqual([]);
  });

  it("runs the real sb binary with the --json envelope flag", async () => {
    // `sb project links` without --json prints a different shape with no `data` wrapper, so the
    // flag is part of the contract. A stub binary records its argv and answers the real envelope.
    const dir = mkdtempSync(join(tmpdir(), "sb-stub-"));
    const bin = join(dir, "fake-sb");
    const argvFile = join(dir, "argv.txt");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argvFile}\nprintf '%s' '{"schema":"substrate-cli/v1","ok":true,"data":{"links":[{"gitRoot":"/a"}]}}'\n`);
    chmodSync(bin, 0o755);
    const previous = process.env.XTRM_SB_BIN;
    process.env.XTRM_SB_BIN = bin;
    try {
      const repos = await seedRepos({ readRemote: () => Promise.resolve("git@github.com:xtrm-dev/xtrm.git") });
      expect(repos).toEqual(["xtrm-dev/xtrm"]);
      expect(readFileSync(argvFile, "utf8").trim().split("\n")).toEqual(["--json", "project", "links"]);
    } finally {
      if (previous === undefined) delete process.env.XTRM_SB_BIN;
      else process.env.XTRM_SB_BIN = previous;
    }
  });
});
