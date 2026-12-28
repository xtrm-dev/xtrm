import { describe, expect, it } from "vitest";
import { githubIssueRow, pullConversationRows, pullRows } from "./github.ts";
import type { GithubIssueSummary, PullRequestDetail, PullRequestSummary } from "../adapters/types.ts";

const pr = (over: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  number: 7,
  title: "fix: a thing",
  author: "w2w9",
  headBranch: "fix/x",
  baseBranch: "main",
  state: "open",
  draft: false,
  checks: "passing",
  review: "approved",
  reviewCount: 1,
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  comments: 0,
  updatedAt: "2026-11-12T10:00:00Z",
  createdAt: "2026-11-11T10:00:00Z",
  mergedAt: null,
  closedAt: null,
  url: "https://github.com/o/r/pull/7",
  body: null,
  ...over,
});

describe("github activity rows (XTRM-757, XTRM-1368)", () => {
  it("stamps an open PR row with its repository and dates it by creation", () => {
    const rows = pullRows(pr(), "o/r");
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row!.id).toBe("github:o/r#7");
    expect(row!.kind).toBe("pr.opened");
    expect(row!.at).toBe(Date.parse("2026-11-11T10:00:00Z"));
    expect(row!.repository).toBe("o/r");
    expect(row!.projectId).toBeNull();
  });

  it("splits a merged PR into opened and merged rows with distinct verified times", () => {
    const rows = pullRows(
      pr({ state: "merged", mergedAt: "2026-11-12T09:30:00Z", updatedAt: "2026-11-12T10:00:00Z" }),
      "o/r",
    );
    expect(rows.map((r) => r.kind)).toEqual(["pr.opened", "pr.merged"]);
    expect(rows.map((r) => r.at)).toEqual([
      Date.parse("2026-11-11T10:00:00Z"),
      Date.parse("2026-11-12T09:30:00Z"),
    ]);
    expect(rows[0]!.id).toBe("github:o/r#7");
    expect(rows[1]!.id).toBe("github:o/r#7:merged");
    for (const row of rows) {
      expect(row.repository).toBe("o/r");
      expect(row.projectId).toBeNull();
    }
    expect(rows[1]!.meta).not.toContainEqual(["dated by", "last update"]);
  });

  it("splits a closed PR using its verified close time, never updatedAt", () => {
    const rows = pullRows(
      pr({ state: "closed", closedAt: "2026-11-12T08:15:00Z", updatedAt: "2026-11-12T10:00:00Z" }),
      "o/r",
    );
    expect(rows.map((r) => r.kind)).toEqual(["pr.opened", "pr.closed"]);
    expect(rows[1]!.at).toBe(Date.parse("2026-11-12T08:15:00Z"));
    expect(rows[1]!.at).not.toBe(Date.parse("2026-11-12T10:00:00Z"));
  });

  it("omits a merged or closed row when no verified terminal time exists", () => {
    const merged = pullRows(pr({ state: "merged", mergedAt: null }), "o/r");
    expect(merged.map((r) => r.kind)).toEqual(["pr.opened"]);
    const closed = pullRows(pr({ state: "closed", closedAt: null }), "o/r");
    expect(closed.map((r) => r.kind)).toEqual(["pr.opened"]);
    expect(merged.some((r) => r.at === Date.parse("2026-11-12T10:00:00Z"))).toBe(false);
  });

  it("never invents a time: an unreadable date yields no open row", () => {
    expect(pullRows(pr({ createdAt: "not a date" }), "o/r")).toEqual([]);
    expect(githubIssueRow({ ...issue(), createdAt: "nope", closedAt: null }, "o/r")).toBeNull();
  });

  it("gives a GitHub issue its own reference kind, not the PR kind, and stamps its repo", () => {
    const row = githubIssueRow(issue(), "o/r")!;
    expect(row.refs).toEqual([{ kind: "gh-issue", ref: "o/r#9" }]);
    expect(row.kind).toBe("issue.closed");
    expect(row.repository).toBe("o/r");
    expect(row.projectId).toBeNull();
  });

  it("maps reviews and comments, stamps their repo, and skips an entry with no usable time", () => {
    const detail = {
      ...pr(),
      mergeable: null,
      mergeableState: null,
      commits: 1,
      files: [],
      reviews: [
        { id: "r1", author: "rev", state: "approved", submittedAt: "2026-11-12T11:00:00Z", body: "ok", url: null },
        { id: "r2", author: "rev", state: "commented", submittedAt: null, body: null, url: null },
      ],
      conversationComments: [{ id: "c1", author: "w2w9", body: "hi", url: null, createdAt: "2026-11-12T12:00:00Z", updatedAt: null }],
      reviewComments: [],
    } as unknown as PullRequestDetail;
    const rows = pullConversationRows(detail, "o/r");
    expect(rows.map((r) => r.kind)).toEqual(["review.approved", "review.commented", "issue_comment"]);
    // The review with no submittedAt falls back to the PR update time, never "now".
    expect(rows[1]!.at).toBe(Date.parse(detail.updatedAt));
    for (const row of rows) {
      expect(row.repository).toBe("o/r");
      expect(row.projectId).toBeNull();
    }
  });
});

function issue(over: Partial<GithubIssueSummary> = {}): GithubIssueSummary {
  return {
    number: 9,
    title: "an issue",
    body: null,
    state: "closed",
    author: "w2w9",
    labels: [],
    comments: 0,
    url: "https://github.com/o/r/issues/9",
    createdAt: "2026-11-10T10:00:00Z",
    updatedAt: "2026-11-11T10:00:00Z",
    closedAt: "2026-11-11T10:00:00Z",
    ...over,
  };
}
