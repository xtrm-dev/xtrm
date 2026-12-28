// The loaders: each one turns a source into a page, and a failure into its own
// error state rather than a partial array.

import { describe, expect, it } from "vitest";
import { GITHUB_CALLS_PER_REPO, GITHUB_LIST_CALLS, REVIEWED_PRS, loadGithub, loadSourceState, loadSubstrate } from "./feed.ts";
import type { GithubAdapter, GithubIssueSummary, PullRequestDetail, PullRequestSummary, RepoEvent, SubstrateAdapter } from "../adapters/types.ts";

const ctx = (over: Partial<Parameters<typeof loadGithub>[0]> = {}) =>
  ({
    repository: "o/r",
    projectId: "prj_x",
    github: { events: async () => [] } as unknown as GithubAdapter,
    substrate: {} as SubstrateAdapter,
    ...over,
  }) as Parameters<typeof loadGithub>[0];

const event = (over: Partial<RepoEvent> = {}): RepoEvent => ({
  id: "evt-1",
  kind: "push",
  rawType: "PushEvent",
  repo: "o/r",
  branch: "main",
  actor: "w",
  action: null,
  title: "fix: pushed",
  body: null,
  url: null,
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  commitCount: 1,
  createdAt: "2026-11-12T00:00:00Z",
  ...over,
});

const pr = (over: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  number: 1,
  title: "t",
  author: "a",
  headBranch: "h",
  baseBranch: "main",
  state: "open",
  draft: false,
  checks: "none",
  review: "none",
  reviewCount: 0,
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  comments: 0,
  updatedAt: "2026-11-12T00:00:00Z",
  createdAt: "2026-11-11T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  url: "u",
  body: null,
  ...over,
});

const issue = (over: Partial<GithubIssueSummary> = {}): GithubIssueSummary => ({
  number: 4,
  title: "an issue",
  body: null,
  state: "open",
  author: "a",
  labels: [],
  comments: 0,
  url: "u",
  createdAt: "2026-11-10T00:00:00Z",
  updatedAt: "2026-11-11T00:00:00Z",
  closedAt: null,
  ...over,
});

describe("activity loaders (XTRM-757, XTRM-1368)", () => {
  it("carries GitHub push events into the github page and drops other event kinds", async () => {
    const github = {
      listPulls: async () => [],
      listIssues: async () => [],
      events: async () => [event(), event({ id: "evt-2", kind: "create", rawType: "CreateEvent" })],
    } as unknown as GithubAdapter;
    const page = await loadGithub(ctx({ github }));
    expect(page.source).toBe("github");
    expect(page.rows.map((r) => r.id)).toEqual(["github:push:evt-1"]);
    expect(page.rows[0]!.repository).toBe("o/r");
  });

  it("reports a failing source as its own error instead of empty rows", async () => {
    const failing = {
      listPulls: async () => [],
      listIssues: async () => [],
      events: async () => { throw new Error("github unavailable"); },
    } as unknown as GithubAdapter;
    const state = await loadSourceState("github", ctx({ github: failing }));
    expect(state.error).toBe("github unavailable");
    expect(state.rows).toEqual([]);
    expect(state.source).toBe("github");
  });

  it("refuses a source with no loader instead of returning an empty page", async () => {
    // `git` was deleted from the union; the guard stays for any future gap.
    const state = await loadSourceState("git" as unknown as Parameters<typeof loadSourceState>[0], ctx());
    expect(state.error).toMatch(/retired/);
    expect(state.rows).toEqual([]);
  });

  it("refuses the substrate source when no project is mapped, with a readable reason", async () => {
    const page = await loadSubstrate(ctx({ projectId: null }));
    expect(page.rows).toEqual([]);
    expect(page.error).toMatch(/no Substrate project/);
  });

  it("stamps substrate rows with the scope's project and mapped repository", async () => {
    const substrate = {
      journalFeed: async () => ({
        entries: [
          { id: "j1", issueRef: "XTRM-1", issueId: "i1", sequence: 1, kind: "note", issueRevision: 1, createdAt: 1_700_000_000_000, semantic: { summary: "a note" } },
        ],
        nextCursor: null,
      }),
    } as unknown as SubstrateAdapter;
    const page = await loadSubstrate(ctx({ repository: "o/r", projectId: "prj_x", substrate }));
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]!.repository).toBe("o/r");
    expect(page.rows[0]!.projectId).toBe("prj_x");
  });

  it("passes the substrate cursor through and returns the next cursor for older pages", async () => {
    const requested: Array<string | null | undefined> = [];
    const substrate = {
      journalFeed: async (_projectId: string, opts?: { cursor?: string | null }) => {
        requested.push(opts?.cursor);
        return opts?.cursor === "cursor-1"
          ? {
              entries: [{ id: "j2", issueRef: "XTRM-2", issueId: "i2", sequence: 1, kind: "note", issueRevision: 1, createdAt: 1_700_000_000_000, semantic: { summary: "older" } }],
              nextCursor: null,
            }
          : {
              entries: [{ id: "j1", issueRef: "XTRM-1", issueId: "i1", sequence: 2, kind: "note", issueRevision: 1, createdAt: 1_700_000_100_000, semantic: { summary: "newer" } }],
              nextCursor: "cursor-1",
            };
      },
    } as unknown as SubstrateAdapter;
    const first = await loadSourceState("substrate", ctx({ repository: "o/r", projectId: "prj_x", substrate }));
    expect(first.cursor).toBe("cursor-1");
    expect(first.rows.map((row) => row.object)).toEqual(["XTRM-1 — newer"]);
    const older = await loadSourceState("substrate", ctx({ repository: "o/r", projectId: "prj_x", substrate }), first.cursor);
    expect(requested).toEqual([null, "cursor-1"]);
    expect(older.cursor).toBeNull();
    expect(older.rows.map((row) => row.object)).toEqual(["XTRM-2 — older"]);
  });

  it("returns one row per github object and skips a row with no readable date", async () => {
    const github = {
      listPulls: async () => [pr({ number: 1 }), pr({ number: 2, createdAt: "not-a-date" })],
      listIssues: async () => [],
      events: async () => [],
      getPull: async () => ({ number: 1, title: "t", reviews: [], conversationComments: [] }) as unknown as PullRequestDetail,
    } as unknown as GithubAdapter;
    const page = await loadGithub(ctx({ github }));
    expect(page.rows.map((r) => r.id)).toEqual(["github:o/r#1"]);
    expect(page.rows.every((r) => r.repository === "o/r")).toBe(true);
  });

  it("does not emit a merged row through the loader when the verified time is absent", async () => {
    const github = {
      listPulls: async () => [pr({ number: 3, state: "merged", mergedAt: null, updatedAt: "2026-11-12T00:00:00Z" })],
      listIssues: async () => [],
      events: async () => [],
      getPull: async () => ({ number: 3, title: "t", reviews: [], conversationComments: [] }) as unknown as PullRequestDetail,
    } as unknown as GithubAdapter;
    const page = await loadGithub(ctx({ github }));
    expect(page.rows.map((r) => r.kind)).toEqual(["pr.opened"]);
  });

  it("runs one GitHub loader per scope within the stated request budget", async () => {
    const calls = { listPulls: 0, listIssues: 0, events: 0, getPull: 0 };
    const github = {
      listPulls: async () => {
        calls.listPulls += 1;
        return Array.from({ length: 10 }, (_, i) => pr({ number: i + 1 }));
      },
      listIssues: async () => {
        calls.listIssues += 1;
        return [issue()];
      },
      events: async () => {
        calls.events += 1;
        return [event()];
      },
      getPull: async (_repo: string, number: number) => {
        calls.getPull += 1;
        return { ...pr({ number }), reviews: [], conversationComments: [], reviewComments: [] } as unknown as PullRequestDetail;
      },
    } as unknown as GithubAdapter;
    const page = await loadGithub(ctx({ github }));
    expect(calls).toEqual({ listPulls: 1, listIssues: 1, events: 1, getPull: REVIEWED_PRS });
    expect(calls.listPulls + calls.listIssues + calls.events).toBe(GITHUB_LIST_CALLS);
    expect(calls.listPulls + calls.listIssues + calls.events + calls.getPull).toBe(GITHUB_CALLS_PER_REPO);
    expect(page.rows.filter((r) => r.source === "github").every((r) => r.repository === "o/r")).toBe(true);
  });
});
