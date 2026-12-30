// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicaliseRepos, checkoutRoots, defaultRegistryPath, loadRegistry, normaliseSlug, seedRepos, slugFromRemoteUrl } from "./github-registry.ts";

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

type RepoAnswer = { status: number; body?: unknown; location?: string };

function fakeGithubFetch(answers: Record<string, RepoAnswer>, calls: string[] = []) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const slug = url.pathname.replace(/^\/repos\//, "");
    const answer = answers[slug] ?? { status: 404, body: { message: "Not Found" } };
    return {
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      headers: new Headers(answer.location ? { location: answer.location } : undefined),
      json: async () => answer.body ?? {},
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("canonicalisation of renamed repositories", () => {
  it("normalises a redirecting slug to GitHub's canonical full_name", async () => {
    const fetchImpl = fakeGithubFetch({
      "mercuryintelligence/old": { status: 200, body: { full_name: "OuterEdge-SH/new" } },
      "mercuryintelligence/current": { status: 200, body: { full_name: "mercuryintelligence/current" } },
    });
    const result = await canonicaliseRepos(["mercuryintelligence/old", "mercuryintelligence/current"], { fetchImpl, cache: new Map() });
    expect(result).toEqual({ repos: ["outeredge-sh/new", "mercuryintelligence/current"], unresolved: [], transient: [] });
  });

  it("follows a 301 Location redirect when fetch does not follow it", async () => {
    const fetchImpl = fakeGithubFetch({
      "mercuryintelligence/old": { status: 301, location: "https://api.github.com/repos/outeredge-sh/moved" },
    });
    const result = await canonicaliseRepos(["mercuryintelligence/old"], { fetchImpl, cache: new Map() });
    expect(result).toEqual({ repos: ["outeredge-sh/moved"], unresolved: [], transient: [] });
  });

  it("collapses duplicates after canonicalisation in first-seen order", async () => {
    const fetchImpl = fakeGithubFetch({
      "mercuryintelligence/old": { status: 200, body: { full_name: "outeredge-sh/new" } },
      "outeredge-sh/new": { status: 200, body: { full_name: "outeredge-sh/new" } },
      "mercuryintelligence/other": { status: 200, body: { full_name: "outeredge-sh/other" } },
    });
    const result = await canonicaliseRepos(["mercuryintelligence/old", "outeredge-sh/new", "mercuryintelligence/other"], { fetchImpl, cache: new Map() });
    expect(result.repos).toEqual(["outeredge-sh/new", "outeredge-sh/other"]);
  });

  it("keeps 404 slugs verbatim and reports them as unresolved", async () => {
    const fetchImpl = fakeGithubFetch({
      "outeredge-sh/new": { status: 200, body: { full_name: "outeredge-sh/new" } },
    });
    const result = await canonicaliseRepos(["mercuryintelligence/gone", "outeredge-sh/new"], { fetchImpl, cache: new Map() });
    expect(result).toEqual({ repos: ["mercuryintelligence/gone", "outeredge-sh/new"], unresolved: ["mercuryintelligence/gone"], transient: [] });
  });

  it("keeps the registry usable when a probe fails", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/repos/mercuryintelligence/broken")) throw new Error("network down");
      const slug = url.pathname.replace(/^\/repos\//, "");
      return { status: 200, ok: true, json: async () => ({ full_name: slug }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const result = await canonicaliseRepos(["mercuryintelligence/broken", "outeredge-sh/ok"], { fetchImpl, cache: new Map() });
    expect(result.repos).toEqual(["mercuryintelligence/broken", "outeredge-sh/ok"]);
    expect(result.unresolved).toEqual([]);
    expect(result.transient).toEqual(["mercuryintelligence/broken"]);
  });

  it("caches transient failures for the TTL window only; 404 probes stay cached", async () => {
    let brokenCalls = 0;
    let goneCalls = 0;
    let clock = 1_000_000;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/repos/mercuryintelligence/broken")) {
        brokenCalls += 1;
        throw new Error("network down");
      }
      if (url.pathname.endsWith("/repos/mercuryintelligence/gone")) {
        goneCalls += 1;
        return { status: 404, ok: false, json: async () => ({ message: "Not Found" }) } as unknown as Response;
      }
      const slug = url.pathname.replace(/^\/repos\//, "");
      return { status: 200, ok: true, json: async () => ({ full_name: slug }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const cache = new Map();
    const opts = { fetchImpl, cache, now: () => clock, transientTtlMs: 60_000 };
    const slugs = ["mercuryintelligence/broken", "mercuryintelligence/gone"];
    await canonicaliseRepos(slugs, opts);
    clock += 30_000;
    await canonicaliseRepos(slugs, opts);
    expect(brokenCalls).toBe(1);
    expect(goneCalls).toBe(1);
    clock += 31_000;
    await canonicaliseRepos(slugs, opts);
    expect(brokenCalls).toBe(2);
    expect(goneCalls).toBe(1);
  });

  it("bounds concurrent probes", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const slug = url.pathname.replace(/^\/repos\//, "");
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return { status: 200, ok: true, json: async () => ({ full_name: slug }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const slugs = Array.from({ length: 20 }, (_, i) => `owner/repo-${i}`);
    const result = await canonicaliseRepos(slugs, { fetchImpl, cache: new Map() });
    expect(result.repos).toEqual(slugs);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("probes each distinct slug only once per cache lifetime, even concurrently", async () => {
    const calls: string[] = [];
    const fetchImpl = fakeGithubFetch({ "mercuryintelligence/old": { status: 200, body: { full_name: "outeredge-sh/new" } } }, calls);
    const cache = new Map();
    const [first, second] = await Promise.all([
      canonicaliseRepos(["mercuryintelligence/old"], { fetchImpl, cache }),
      canonicaliseRepos(["mercuryintelligence/old"], { fetchImpl, cache }),
    ]);
    expect(first.repos).toEqual(["outeredge-sh/new"]);
    expect(second.repos).toEqual(["outeredge-sh/new"]);
    expect(calls).toEqual(["/repos/mercuryintelligence/old"]);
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
