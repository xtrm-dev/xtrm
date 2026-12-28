import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AdaptersProvider, fixtureAdapters, type GithubAdapter, type PullRequestDetail, type PullRequestSummary, type SubstrateAdapter } from "../adapters/index.tsx";
import type { ActivityScope } from "../activity/types.ts";
import { MAX_ACTIVITY_CONCURRENT_QUERIES, useActivityFeed } from "./queries.ts";

const pr = (repo: string, number: number): PullRequestSummary => ({
  number,
  title: `${repo} change`,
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
  url: `https://github.com/${repo}/pull/${number}`,
  body: null,
});

const entry = (id: string, issueRef: string) => ({
  id,
  issueRef,
  issueId: `iss_${id}`,
  sequence: 1,
  kind: "note",
  issueRevision: 1,
  createdAt: 1_700_000_000_000,
  participantId: "w",
  semantic: { summary: `summary ${id}` },
});

function setup() {
  const listPulls = vi.fn(async (repo: string) => {
    if (repo === "o/a") throw new Error("github a down");
    return [pr(repo, 1)];
  });
  const journalFeed = vi.fn(async (projectId: string, opts?: { cursor?: string | null }) => {
    if (projectId === "p2") throw new Error("substrate p2 down");
    if (opts?.cursor === "c1") return { entries: [entry("j2", "XTRM-2")], nextCursor: null };
    return { entries: [entry("j1", "XTRM-1")], nextCursor: "c1" };
  });
  const github = {
    ...fixtureAdapters.github,
    listPulls,
    listIssues: async () => [],
    events: async () => [],
    getPull: async (repo: string, number: number) => ({ ...pr(repo, number), reviews: [], conversationComments: [], reviewComments: [] }) as unknown as PullRequestDetail,
  } as unknown as GithubAdapter;
  const substrate = { ...fixtureAdapters.substrate, journalFeed } as unknown as SubstrateAdapter;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><AdaptersProvider adapters={{ ...fixtureAdapters, github, substrate }}>{children}</AdaptersProvider></QueryClientProvider>
  );
  return { client, wrapper, listPulls, journalFeed };
}

const scopes: ActivityScope[] = [
  { repository: "o/a", projectId: "p1" },
  { repository: "o/b", projectId: "p2" },
  // Duplicate scope must not spawn a second set of loaders or query keys.
  { repository: "o/a", projectId: "p1" },
];

describe("useActivityFeed multi-scope (XTRM-1368)", () => {
  it("runs once per explicit scope x source and keeps one failing repo/source local", async () => {
    const { client, wrapper, listPulls, journalFeed } = setup();
    const { result } = renderHook(() => useActivityFeed({ scopes }), { wrapper });
    await waitFor(() => expect(result.current.states.every((s) => !s.pending)).toBe(true));

    expect(result.current.states).toHaveLength(4);
    const find = (repository: string, source: "substrate" | "github") =>
      result.current.states.find((s) => s.scope.repository === repository && s.source === source)!;

    expect(find("o/a", "github").error).toBe("github a down");
    expect(find("o/a", "github").rows).toEqual([]);
    expect(find("o/b", "github").error).toBeNull();
    expect(find("o/b", "github").rows.map((r) => r.repository)).toEqual(["o/b"]);
    expect(find("o/a", "substrate").error).toBeNull();
    expect(find("o/a", "substrate").rows[0]).toMatchObject({ repository: "o/a", projectId: "p1" });
    expect(find("o/b", "substrate").error).toBe("substrate p2 down");

    expect(listPulls).toHaveBeenCalledTimes(2);
    expect(journalFeed).toHaveBeenCalledTimes(2);
    const keys = client.getQueryCache().getAll().map((q) => q.queryKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        ["activity", "substrate", "o/a", "p1"],
        ["activity", "github", "o/a", "p1"],
        ["activity", "substrate", "o/b", "p2"],
        ["activity", "github", "o/b", "p2"],
      ]),
    );
    expect(keys).toHaveLength(4);
  });

  it("bounds concurrent scope x source query execution to the configured cap", async () => {
    let active = 0;
    let maxActive = 0;
    const journalFeed = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { entries: [], nextCursor: null };
    });
    const substrate = { ...fixtureAdapters.substrate, journalFeed } as unknown as SubstrateAdapter;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <AdaptersProvider adapters={{ ...fixtureAdapters, github: fixtureAdapters.github, substrate }}>{children}</AdaptersProvider>
      </QueryClientProvider>
    );
    const manyScopes: ActivityScope[] = Array.from({ length: 10 }, (_, index) => ({
      repository: `o/r${index}`,
      projectId: `p${index}`,
    }));
    const { result } = renderHook(() => useActivityFeed({ scopes: manyScopes, enabled: { github: false } }), { wrapper });
    await waitFor(
      () => expect(result.current.states.filter((state) => state.source === "substrate").every((state) => !state.pending)).toBe(true),
      { timeout: 5_000 },
    );
    expect(journalFeed).toHaveBeenCalledTimes(10);
    expect(maxActive).toBe(MAX_ACTIVITY_CONCURRENT_QUERIES);
  });

  it("appends an older page only to the scope and source that asked for it", async () => {
    const { wrapper } = setup();
    const scopeA = scopes[0]!;
    const { result } = renderHook(() => useActivityFeed({ scopes: [scopeA, scopes[1]!] }), { wrapper });
    await waitFor(() => expect(result.current.states.every((s) => !s.pending)).toBe(true));
    await act(async () => { await result.current.loadOlder(scopeA, "substrate"); });
    const p1 = result.current.states.find((s) => s.scope.projectId === "p1" && s.source === "substrate")!;
    const p2 = result.current.states.find((s) => s.scope.projectId === "p2" && s.source === "substrate")!;
    expect(p1.rows.map((r) => r.object)).toEqual([
      expect.stringContaining("summary j1"),
      expect.stringContaining("summary j2"),
    ]);
    expect(p1.cursor).toBeNull();
    expect(p2.rows).toEqual([]);
    expect(p2.error).toBe("substrate p2 down");
  });
});
