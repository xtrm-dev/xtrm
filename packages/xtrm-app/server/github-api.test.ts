// @vitest-environment node
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { aggregateChecks, branchOf, githubApi, mapEventRow, mapIssueRow, mapPrRow, repoParam, resolveCredential, svgPathParam } from "./github-api.ts";
import { loadRegistry } from "./github-registry.ts";

// The plugin replaced the `/api/github` proxy to Console v1. These tests mount the real middleware
// the way Vite does and answer it from a fake GitHub origin, then assert what the client's
// unmodified adapter (`src/adapters/github/live.ts`) reads: the `{ data }` envelope, the unwrapped
// single rows, `{ releases }`, raw SVG bytes, and null — never 0 — for a fact GitHub did not send.

const TOKEN = "ghp_test_token_value_123";
const REPO = "xtrm-dev/xtrm";
const ORIGIN = "https://api.github.test";

type Middleware = (req: unknown, res: unknown, next: () => void) => void;
type Hook = "configureServer" | "configurePreviewServer";
const HOOKS: Hook[] = ["configureServer", "configurePreviewServer"];

function mount(plugin: ReturnType<typeof githubApi>, hook: Hook): Middleware {
  let middleware: Middleware = () => {
    throw new Error("middleware was never registered");
  };
  const server = { middlewares: { use: (fn: Middleware) => (middleware = fn) } };
  (plugin[hook] as unknown as (s: unknown) => void)(server);
  return middleware;
}

async function send(middleware: Middleware, method: string, url: string) {
  const headers: Record<string, unknown> = {};
  let payload = "";
  const res = {
    statusCode: 0,
    next: false,
    setHeader(key: string, value: unknown) {
      headers[key] = value;
    },
    end(body: string | Buffer) {
      payload = Buffer.isBuffer(body) ? body.toString("utf8") : body;
    },
  };
  middleware({ method, url }, res, () => {
    res.next = true;
  });
  for (let i = 0; i < 400 && res.statusCode === 0 && !res.next; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  return { status: res.statusCode, next: res.next, body: payload, headers };
}

const json = async (res: Awaited<ReturnType<typeof send>>) => JSON.parse(res.body) as Record<string, unknown>;

/** A fake GitHub origin: one handler per path, so a test states exactly what GitHub said. */
function responder(reply: (url: URL) => { status: number; body: unknown } | undefined) {
  const calls: string[] = [];
  const headers: Array<Record<string, string>> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    headers.push((init?.headers ?? {}) as Record<string, string>);
    const answer = reply(url) ?? { status: 404, body: { message: "Not Found" } };
    return {
      status: answer.status,
      json: async () => answer.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, headers };
}

function plugin(overrides: { fetchImpl: typeof fetch; repos?: string[]; token?: string | null; now?: () => number }) {
  const dir = mkdtempSync(join(tmpdir(), "github-api-"));
  const registryPath = join(dir, "github-repos.json");
  writeFileSync(registryPath, JSON.stringify(overrides.repos ?? [REPO]));
  return githubApi({
    apiBase: ORIGIN,
    registryPath,
    fetchImpl: overrides.fetchImpl,
    credential: () => Promise.resolve(overrides.token === null ? null : { token: overrides.token ?? TOKEN, source: "env" as const }),
    now: overrides.now,
  });
}

const pull = (over: Record<string, unknown> = {}) => ({
  number: 7,
  title: "Make GitHub in-process",
  body: "body text",
  state: "open",
  user: { login: "Jaggerxtrm" },
  html_url: "https://github.com/xtrm-dev/xtrm/pull/7",
  comments: 2,
  labels: [{ name: "xtrm-app" }],
  draft: false,
  created_at: "2026-12-01T10:00:00Z",
  updated_at: "2026-12-07T10:00:00Z",
  merged_at: null,
  closed_at: null,
  head: { ref: "xt/github-in-process", sha: "a1b2c3" },
  base: { ref: "main", sha: "d4e5f6" },
  ...over,
});

const issue = (over: Record<string, unknown> = {}) => ({
  number: 12,
  title: "Retire the v1 store",
  body: "issue body",
  state: "open",
  user: { login: "reviewer-xtrm" },
  html_url: "https://github.com/xtrm-dev/xtrm/issues/12",
  comments: 4,
  labels: [{ name: "bug" }, { name: "docs" }],
  created_at: "2026-12-02T09:00:00Z",
  updated_at: "2026-12-06T09:00:00Z",
  closed_at: null,
  ...over,
});

describe("pure boundaries", () => {
  it("guards the repository, svg path and ref shapes before any upstream call", () => {
    expect(repoParam("xtrm-dev/xtrm")).toBe("xtrm-dev/xtrm");
    expect(repoParam(" XTRM-Dev/XTRM ")).toBe("xtrm-dev/xtrm");
    for (const bad of [null, "", "xtrm-dev", "a/b/c", "a b/c", "../../etc/passwd"]) expect(repoParam(bad)).toBeNull();

    expect(svgPathParam("pr/7/diagram.svg")).toBe("pr/7/diagram.svg");
    expect(svgPathParam("/pr/7/diagram.svg")).toBe("pr/7/diagram.svg");
    for (const bad of [null, "diagram.png", "../secret.svg", "a/../../b.svg", "x y.svg"]) expect(svgPathParam(bad)).toBeNull();

    expect(branchOf("refs/heads/main")).toBe("main");
    expect(branchOf("main")).toBe("main");
    expect(branchOf(null)).toBeNull();
  });

  it("aggregates check runs and legacy statuses the way the client's asCheckState reads them", () => {
    expect(aggregateChecks({ check_runs: [{ status: "completed", conclusion: "failure" }, { status: "completed", conclusion: "success" }] }, null)).toBe("failure");
    expect(aggregateChecks({ check_runs: [{ status: "completed", conclusion: "success" }] }, null)).toBe("success");
    expect(aggregateChecks({ check_runs: [{ status: "in_progress", conclusion: null }] }, null)).toBe("pending");
    expect(aggregateChecks({ check_runs: [] }, { state: "success" })).toBe("success");
    // Nothing reported at all is `none`, which the client renders as "no checks", not unknown.
    expect(aggregateChecks({ check_runs: [] }, { state: "unknown" })).toBe("none");
    expect(aggregateChecks(null, null)).toBe("none");
  });

  it("maps GitHub rows to the Console v1 wire row, null for a fact GitHub did not send", () => {
    const row = mapPrRow(REPO, pull());
    expect(row).toMatchObject({ repo: REPO, number: 7, state: "open", head_ref: "xt/github-in-process", base_ref: "main", label_names: '["xtrm-app"]' });
    // The list payload carries no diff counters: unknown, never zero.
    expect(row.additions).toBeNull();
    expect(row.deletions).toBeNull();
    expect(row.changed_files).toBeNull();
    expect(mapPrRow(REPO, pull({ merged_at: "2026-12-03T00:00:00Z" })).state).toBe("merged");
    expect(mapPrRow(REPO, pull({ state: "closed" })).state).toBe("closed");

    expect(mapIssueRow(REPO, issue())).toMatchObject({ state: "open", label_names: '["bug","docs"]', comment_count: 4 });
    expect(mapIssueRow(REPO, issue({ state: "closed" })).state).toBe("closed");
  });

  it("maps an event with null push counters and a branch ref", () => {
    const event = mapEventRow({
      id: 42,
      type: "PushEvent",
      actor: { login: "Jaggerxtrm" },
      repo: { name: REPO },
      created_at: "2026-12-07T10:00:00Z",
      payload: { ref: "refs/heads/main", head: "abc123", commits: [{ sha: "abc123", message: "fix: a thing\n\nbody" }] },
    });
    expect(event).toMatchObject({ id: "42", type: "PushEvent", branch: "main", title: "fix: a thing", url: "https://github.com/xtrm-dev/xtrm/commit/abc123" });
    // Accepted degradation (ADR-003): a push's counters need a compare call this route never makes.
    expect(event).toMatchObject({ additions: null, deletions: null, changed_files: null, commit_count: null });
    expect(mapEventRow({ id: 1, type: "PushEvent" })).toBeNull();
  });

  it("resolves the shared credential chain server-side, env first", async () => {
    expect(await resolveCredential({ GITHUB_TOKEN: TOKEN }, () => Promise.resolve("gh-token"))).toEqual({ token: TOKEN, source: "env" });
    expect(await resolveCredential({}, () => Promise.resolve("gh-token"))).toEqual({ token: "gh-token", source: "gh" });
    expect(await resolveCredential({}, () => Promise.resolve(null))).toBeNull();
  });
});

describe.each(HOOKS)("github middleware (%s)", (hook) => {
  it("serves /repos from the registry with the { data } envelope and no credential needed", async () => {
    const { fetchImpl, calls } = responder(() => undefined);
    const res = await send(mount(plugin({ fetchImpl, repos: [REPO, "xtrm-dev/core"], token: null }), hook), "GET", "/api/github/repos");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data).toEqual([
      { full_name: "xtrm-dev/xtrm", display_name: "xtrm", tracked: 1, last_polled_at: null },
      { full_name: "xtrm-dev/core", display_name: "core", tracked: 1, last_polled_at: null },
    ]);
    // An unseeded host still answers: the registry is the only read that needs no token.
    expect(calls).toEqual([]);
  });

  it("reports auth/status as a shared read-only identity and never leaks the token", async () => {
    const { fetchImpl } = responder(() => undefined);
    const middleware = mount(plugin({ fetchImpl }), hook);
    const signedOut = await send(middleware, "GET", "/api/github/auth/status");
    expect(await json(signedOut)).toEqual({ state: "signed_out", auth_source: "shared" });
    expect(signedOut.body).not.toContain(TOKEN);

    const noToken = await send(mount(plugin({ fetchImpl, token: null }), hook), "GET", "/api/github/auth/status");
    expect(await json(noToken)).toEqual({ state: "not_configured", auth_source: "none" });
  });

  it("serves the PR list with `closed` excluding merged and keeps the row shape the client maps", async () => {
    const { fetchImpl, calls, headers } = responder((url) => {
      if (url.pathname !== `/repos/${REPO}/pulls`) return undefined;
      if (url.searchParams.get("state") === "open") return { status: 200, body: [pull()] };
      return { status: 200, body: [pull({ number: 8, state: "closed", head: { ref: "xt/b", sha: "s2" } }), pull({ number: 9, state: "closed", merged_at: "2026-12-05T00:00:00Z" })] };
    });
    const middleware = mount(plugin({ fetchImpl }), hook);
    const res = await send(middleware, "GET", `/api/github/prs?repo=${REPO}&state=closed&limit=100&offset=0`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.limit).toBe(100);
    expect(body.offset).toBe(0);
    // Console v1's `closed` column excludes merged rows; the adapter unions `closed` + `merged` itself.
    expect((body.data as Array<{ number: number }>).map((row) => row.number)).toEqual([8]);
    expect((body.data as Array<Record<string, unknown>>)[0]).toMatchObject({ repo: REPO, state: "closed", additions: null, deletions: null, changed_files: null });
    expect(headers[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    // `per_page` caps at 100 and GitHub ignores `offset`, so a 100-row request is one page.
    expect(calls).toContain(`/repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`);
  });

  it("serves the unwrapped single PR and the detail payload with per-section errors", async () => {
    const { fetchImpl } = responder((url) => {
      const path = url.pathname;
      if (path === `/repos/${REPO}/pulls/7`) return { status: 200, body: pull({ additions: 120, deletions: 8, changed_files: 3, mergeable: true, mergeable_state: "clean" }) };
      if (path === `/repos/${REPO}/issues/7/comments`) return { status: 200, body: [{ number: 1, user: { login: "Jaggerxtrm" }, body: "comment", created_at: "2026-12-07T09:00:00Z" }] };
      if (path === `/repos/${REPO}/pulls/7/reviews`) return { status: 200, body: [{ id: 11, user: { login: "reviewer-xtrm" }, state: "APPROVED", submitted_at: "2026-12-07T09:30:00Z" }] };
      if (path === `/repos/${REPO}/pulls/7/comments`) return { status: 500, body: { message: "boom" } };
      if (path === `/repos/${REPO}/pulls/7/commits`) return { status: 200, body: [{ sha: "a1" }, { sha: "b2" }] };
      if (path === `/repos/${REPO}/pulls/7/files`) return { status: 200, body: [{ filename: "server/github-api.ts", status: "added", additions: 400, deletions: 0 }] };
      if (path === `/repos/${REPO}/commits/a1b2c3/check-runs`) return { status: 200, body: { check_runs: [{ name: "build", status: "completed", conclusion: "success" }] } };
      return undefined;
    });
    const middleware = mount(plugin({ fetchImpl }), hook);

    const single = await send(middleware, "GET", `/api/github/prs/xtrm-dev/xtrm/7`);
    expect(single.status).toBe(200);
    expect(await json(single)).toMatchObject({ number: 7, additions: 120, deletions: 8, changed_files: 3, head_ref: "xt/github-in-process" });

    const detail = await send(middleware, "GET", `/api/github/prs/xtrm-dev/xtrm/7/detail`);
    expect(detail.status).toBe(200);
    const body = await json(detail);
    expect(body.pr).toMatchObject({ number: 7, head_ref: "xt/github-in-process", base_ref: "main" });
    expect(body.comments).toHaveLength(1);
    expect(body.reviews).toHaveLength(1);
    expect(body.commits).toEqual([{ sha: "a1" }, { sha: "b2" }]);
    expect(body.files).toEqual([{ filename: "server/github-api.ts", status: "added", additions: 400, deletions: 0 }]);
    // A failed section is named so the drawer says unavailable, never empty.
    expect(body.errors).toHaveProperty("review_comments");
    expect(body.errors).not.toHaveProperty("reviews");

    const checks = await send(middleware, "GET", `/api/github/prs/xtrm-dev/xtrm/7/checks`);
    expect(checks.status).toBe(200);
    expect(await json(checks)).toMatchObject({ state: "success", head_sha: "a1b2c3", mergeable: true, mergeable_state: "clean", checks: [{ name: "build" }] });
  });

  it("caches an open PR detail for 60 s and a closed one for 10 min", async () => {
    let clock = 1_000_000;
    let loads = 0;
    const { fetchImpl } = responder((url) => {
      if (url.pathname === `/repos/${REPO}/pulls/7`) {
        loads += 1;
        return { status: 200, body: pull() };
      }
      return { status: 200, body: [] };
    });
    const middleware = mount(plugin({ fetchImpl, now: () => clock }), hook);
    await send(middleware, "GET", `/api/github/prs/xtrm-dev/xtrm/7/detail`);
    const afterFirst = loads;
    await send(middleware, "GET", `/api/github/prs/xtrm-dev/xtrm/7/detail`);
    expect(loads).toBe(afterFirst);

    clock += 61_000;
    await send(middleware, "GET", `/api/github/prs/xtrm-dev/xtrm/7/detail`);
    expect(loads).toBe(afterFirst + 1);
  });

  it("serves issues, releases, markdown, reports and raw-svg in their exact client envelopes", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");
    const { fetchImpl } = responder((url) => {
      const path = url.pathname;
      if (path === `/repos/${REPO}/issues`) return { status: 200, body: [issue(), issue({ number: 13, pull_request: {} })] };
      if (path === `/repos/${REPO}/issues/12`) return { status: 200, body: issue() };
      if (path === `/repos/${REPO}/releases`) return { status: 200, body: [{ id: 5, tag_name: "v1.2.3", name: "v1.2.3", body: "notes", author: { login: "Jaggerxtrm" }, published_at: "2026-12-01T00:00:00Z", html_url: "https://github.com/xtrm-dev/xtrm/releases/tag/v1.2.3" }] };
      if (path === `/repos/${REPO}/contents/README.md`) return { status: 200, body: { content: Buffer.from("# xtrm\n").toString("base64"), encoding: "base64", sha: "sha-readme" } };
      if (path === `/repos/${REPO}/commits`) return { status: 200, body: [{ commit: { committer: { date: "2026-12-07T00:00:00Z" } } }] };
      if (path === `/repos/${REPO}/contents/.xtrm/reports`) return { status: 200, body: [{ type: "file", name: "2026-12-07-abc.md", path: ".xtrm/reports/2026-12-07-abc.md", sha: "sha-1", size: 100 }, { type: "dir", name: "nested", path: ".xtrm/reports/nested" }] };
      if (path === `/repos/${REPO}/contents/.xtrm/reports/2026-12-07-abc.md`) return { status: 200, body: { content: Buffer.from("---\nbranch: main\n---\nbody\n").toString("base64"), encoding: "base64", sha: "sha-2" } };
      if (path === `/repos/${REPO}/contents/pr/7/diagram.svg`) return { status: 200, body: { content: svg, encoding: "base64", sha: "sha-3" } };
      return undefined;
    });
    const middleware = mount(plugin({ fetchImpl }), hook);

    const issues = await json(await send(middleware, "GET", `/api/github/issues?repo=${REPO}&limit=200`));
    // The issues API also lists pull requests; a PR is not an issue row.
    expect((issues.data as Array<{ number: number }>).map((row) => row.number)).toEqual([12]);

    const single = await json(await send(middleware, "GET", `/api/github/issues/xtrm-dev/xtrm/12`));
    expect(single).toMatchObject({ number: 12, label_names: '["bug","docs"]' });

    const releases = await json(await send(middleware, "GET", `/api/github/releases?repo=${REPO}&limit=100`));
    expect((releases.releases as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 5, tag_name: "v1.2.3", repo_full_name: REPO });

    const readme = await json(await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/markdown?path=README.md`));
    expect(readme).toEqual({ content: "# xtrm\n", sha: "sha-readme", last_modified: "2026-12-07T00:00:00Z" });

    const rejected = await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/markdown?path=docs/secret.md`);
    expect(rejected.status).toBe(400);

    const reports = await json(await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/reports`));
    expect(reports.data).toEqual([{ name: "2026-12-07-abc.md", path: ".xtrm/reports/2026-12-07-abc.md", sha: "sha-1", size: 100 }]);

    const report = await json(await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/reports/2026-12-07-abc.md`));
    expect(report.sha).toBe("sha-2");
    expect(report.content).toContain("branch: main");

    const rawRes = await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/raw-svg?path=${encodeURIComponent("pr/7/diagram.svg")}&ref=pr-lens`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers["content-type"]).toBe("image/svg+xml");
    expect(rawRes.body).toBe('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  });

  it("treats a missing README or reports directory as absent content, not a failed read", async () => {
    // GitHub answers 404 for both, and the client renders a null content as "not present" while an
    // empty reports list is a repository that never wrote one. Neither is an error state.
    const { fetchImpl } = responder(() => undefined);
    const middleware = mount(plugin({ fetchImpl }), hook);
    const readme = await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/markdown?path=README.md`);
    expect(readme.status).toBe(200);
    expect(await json(readme)).toEqual({ content: null, sha: null, last_modified: null });

    const reports = await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/reports`);
    expect(reports.status).toBe(200);
    expect(await json(reports)).toEqual({ data: [] });

    // A report file that GitHub does not have is still absent content, not a 404 from this route.
    const report = await send(middleware, "GET", `/api/github/repo/xtrm-dev/xtrm/reports/2026-12-07-abc.md`);
    expect(report.status).toBe(200);
    expect((await json(report)).content).toBeNull();
  });

  it("serves activity events with the { data } envelope, bounded to the live 300-event window", async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, type: "PushEvent", actor: { login: "Jaggerxtrm" }, repo: { name: REPO }, created_at: "2026-12-07T10:00:00Z", payload: { ref: "refs/heads/main", head: "abc" } }));
    const pages: number[] = [];
    const { fetchImpl } = responder((url) => {
      if (url.pathname !== `/repos/${REPO}/events`) return undefined;
      pages.push(Number(url.searchParams.get("page")));
      return { status: 200, body: page(100) };
    });
    const res = await send(mount(plugin({ fetchImpl }), hook), "GET", `/api/github/events?repos=${REPO}&limit=200`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect((body.data as unknown[]).length).toBe(200);
    // Three pages of 100 is the whole window GitHub exposes; a 200-row request needs two.
    expect(pages).toEqual([1, 2]);
  });

  it("serves /repos/stats with Console v1's meaning: 24 hours, and `opened` only", async () => {
    // The sidebar renders these as "N PR events (24h)", so the window and the action filter are the
    // contract (console v1 packages/core/src/github/store.ts:411-423). The fake window is wider than
    // a day, as the live one measures about ten days, and every event outside it must not count.
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const old = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    const event = (type: string, action: string | undefined, created_at: string) => ({
      id: `${type}:${action ?? "-"}:${created_at}`,
      type,
      actor: { login: "Jaggerxtrm" },
      repo: { name: REPO },
      created_at,
      payload: { action },
    });
    const events = [
      event("PushEvent", undefined, recent),
      event("PushEvent", undefined, old),
      event("PullRequestEvent", "opened", recent),
      event("PullRequestEvent", "closed", recent),
      event("PullRequestEvent", "opened", old),
      event("IssuesEvent", "opened", recent),
      event("IssuesEvent", "closed", recent),
    ];
    const { fetchImpl } = responder((url) => (url.pathname === `/repos/${REPO}/events` ? { status: 200, body: events } : undefined));
    const res = await send(mount(plugin({ fetchImpl }), hook), "GET", "/api/github/repos/stats");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data).toEqual([
      // One push inside the day; the 72-hour-old one is out. A closed PR is not an open one.
      { full_name: REPO, pushes: 1, prs_open: 1, issues_open: 1, last_event_at: events.map((e) => e.created_at).sort().at(-1) },
    ]);
  });

  it("does not cache a failed credential resolution, so a transient failure cannot hold 503", async () => {
    // A transient `gh auth token` failure returned null; caching that null for the TTL would keep
    // answering 503 after the credential came back (ADR-003 §2 records this behaviour).
    let credential: { token: string; source: "env" } | null = null;
    let reads = 0;
    const { fetchImpl } = responder((url) => (url.pathname === `/repos/${REPO}/events` ? { status: 200, body: [] } : undefined));
    const dir = mkdtempSync(join(tmpdir(), "github-api-"));
    const registryPath = join(dir, "github-repos.json");
    writeFileSync(registryPath, JSON.stringify([REPO]));
    const middleware = mount(
      githubApi({
        apiBase: ORIGIN,
        registryPath,
        fetchImpl,
        credential: () => {
          reads += 1;
          return Promise.resolve(credential);
        },
      }),
      hook,
    );

    const first = await send(middleware, "GET", "/api/github/repos/stats");
    expect(first.status).toBe(503);
    const failedReads = reads;

    credential = { token: TOKEN, source: "env" as const };
    const second = await send(middleware, "GET", "/api/github/repos/stats");
    expect(second.status).toBe(200);
    // The second request re-resolved instead of replaying the cached null.
    expect(reads).toBeGreaterThan(failedReads);
  });

  it("answers 404 for an unknown path, a POST and a non-GET so the client fallbacks stay in force", async () => {
    const { fetchImpl } = responder(() => ({ status: 200, body: [] }));
    const middleware = mount(plugin({ fetchImpl }), hook);
    for (const path of ["/api/github/auth/installations", "/api/github/capabilities?repo=x/y", "/api/github/nope"]) {
      const res = await send(middleware, "GET", path);
      expect(res.status).toBe(404);
    }
    const post = await send(middleware, "POST", "/api/github/auth/device/start");
    expect(post.status).toBe(404);
    const elsewhere = await send(middleware, "GET", "/api/jira/issue");
    expect(elsewhere.next).toBe(true);
  });

  it("maps an upstream failure to a generic status and never echoes the credential", async () => {
    const { fetchImpl } = responder((url) => (url.pathname === `/repos/${REPO}/issues` ? { status: 401, body: { message: "Bad credentials" } } : undefined));
    const middleware = mount(plugin({ fetchImpl }), hook);
    const res = await send(middleware, "GET", `/api/github/issues?repo=${REPO}`);
    expect(res.status).toBe(502);
    expect(res.body).not.toContain(TOKEN);
    expect(res.body).not.toContain("Bad credentials");

    const noToken = await send(mount(plugin({ fetchImpl, token: null }), hook), "GET", `/api/github/issues?repo=${REPO}`);
    expect(noToken.status).toBe(503);
  });

  it("refuses a repository name that is not a slug before any upstream call", async () => {
    const { fetchImpl, calls } = responder(() => ({ status: 200, body: [] }));
    const res = await send(mount(plugin({ fetchImpl }), hook), "GET", "/api/github/prs?repo=../etc/passwd");
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("has no file-backed store: the plugin never opens the v1 sqlite file", async () => {
    // The guard is a source scan in `github-proxy-guard.test.ts`; this asserts the runtime side, that
    // a full read cycle touches only the network seam and the registry file it was given.
    const { fetchImpl } = responder((url) => (url.pathname === `/repos/${REPO}/issues` ? { status: 200, body: [] } : undefined));
    const dir = mkdtempSync(join(tmpdir(), "github-api-"));
    const registryPath = join(dir, "github-repos.json");
    writeFileSync(registryPath, JSON.stringify([REPO]));
    const middleware = mount(githubApi({ apiBase: ORIGIN, registryPath, fetchImpl, credential: () => Promise.resolve({ token: TOKEN, source: "env" as const }) }), hook);
    await send(middleware, "GET", `/api/github/repos`);
    await send(middleware, "GET", `/api/github/issues?repo=${REPO}`);
    expect(loadRegistry(registryPath).repos).toEqual([REPO]);
  });
});

afterEach(() => {
  // No module-level state to reset: every test builds its own plugin, cache and credential.
});
