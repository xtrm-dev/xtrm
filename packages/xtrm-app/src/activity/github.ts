// GitHub source (XTRM-757): pull requests, issues, reviews and comments only.
// The operator ruling excluded PushEvent, so a commit is never seen twice: the
// git source owns commits.

import type { GithubIssueSummary, PullRequestDetail, PullRequestSummary } from "../adapters/types.ts";
import type { ActivityRow } from "./types.ts";

const PR_VERB = { open: "opened", merged: "merged", closed: "closed" } as const;

/** A row needs a real timestamp: an unparsable date means no row, never "now". */
function parseAt(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/** GitHub rows carry their repository; project attribution is Substrate's row field. */
function githubAttribution(repo: string): Pick<ActivityRow, "repository" | "projectId"> {
  return { repository: repo, projectId: null };
}

function pullRefs(repo: string, number: number): ActivityRow["refs"] {
  return [{ kind: "pr", ref: `${repo}#${number}` }];
}

function pullMeta(pr: PullRequestSummary, state: PullRequestSummary["state"]): Array<[string, string]> {
  return [
    ["state", state],
    ["branch", `${pr.headBranch ?? "unknown"} → ${pr.baseBranch ?? "unknown"}`],
    ["review", pr.review ?? "unknown"],
    ["checks", pr.checks ?? "unknown"],
  ];
}

/**
 * One PR yields its opening row dated by `createdAt`, plus a merged/closed row
 * only when the adapter carries a verified merge/close time. `updatedAt` is
 * never a merge/close time: without a verified timestamp the terminal row is
 * omitted rather than misdated.
 */
export function pullRows(pr: PullRequestSummary, repo: string): ActivityRow[] {
  const rows: ActivityRow[] = [];
  const openedAt = parseAt(pr.createdAt);
  if (openedAt !== null) {
    rows.push({
      id: `github:${repo}#${pr.number}`,
      source: "github",
      ...githubAttribution(repo),
      kind: "pr.opened",
      actor: pr.author,
      verb: pr.draft ? "opened a draft" : "opened",
      object: `${repo}#${pr.number} ${pr.title}`,
      refs: pullRefs(repo, pr.number),
      at: openedAt,
      meta: pullMeta(pr, "open"),
      body: pr.body,
    });
  }
  if (pr.state === "open") return rows;
  const terminalAt = parseAt(pr.state === "merged" ? pr.mergedAt : pr.closedAt);
  if (terminalAt === null) return rows;
  rows.push({
    id: `github:${repo}#${pr.number}:${pr.state}`,
    source: "github",
    ...githubAttribution(repo),
    kind: `pr.${pr.state}`,
    actor: pr.author,
    verb: PR_VERB[pr.state],
    object: `${repo}#${pr.number} ${pr.title}`,
    refs: pullRefs(repo, pr.number),
    at: terminalAt,
    meta: pullMeta(pr, pr.state),
    body: pr.body,
  });
  return rows;
}

export function githubIssueRow(issue: GithubIssueSummary, repo: string): ActivityRow | null {
  const at = parseAt(issue.closedAt ?? issue.createdAt);
  if (at === null) return null;
  return {
    id: `github:issue:${repo}#${issue.number}`,
    source: "github",
    ...githubAttribution(repo),
    kind: issue.closedAt === null ? "issue.opened" : "issue.closed",
    actor: issue.author,
    verb: issue.closedAt === null ? "opened" : "closed",
    object: `${repo}#${issue.number} ${issue.title}`,
    // A GitHub issue is not a Substrate issue and not a pull request: it has its
    // own reference kind so the chip opens the GitHub issue, not the PR.
    refs: [{ kind: "gh-issue", ref: `${repo}#${issue.number}` }],
    at,
    meta: [
      ["state", issue.closedAt === null ? "open" : "closed"],
      ["labels", issue.labels.join(", ") || "none"],
    ],
    body: issue.body,
  };
}

/** Reviews and conversation comments of one pull request. */
export function pullConversationRows(detail: PullRequestDetail, repo: string): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const review of detail.reviews) {
    const at = parseAt(review.submittedAt ?? detail.updatedAt);
    if (at === null) continue;
    rows.push({
      id: `github:review:${review.id}`,
      source: "github",
      ...githubAttribution(repo),
      kind: `review.${review.state}`,
      actor: review.author,
      verb: review.state === "approved" ? "approved" : review.state === "changes_requested" ? "requested changes on" : "reviewed",
      object: `${repo}#${detail.number} ${detail.title}`,
      refs: pullRefs(repo, detail.number),
      at,
      meta: [
        ["review", review.state],
        ...(review.submittedAt === null ? [["dated by", "pr last update"] as [string, string]] : []),
        ["pr", `${repo}#${detail.number}`],
      ],
      body: review.body,
    });
  }
  for (const comment of detail.conversationComments) {
    const at = parseAt(comment.createdAt);
    if (at === null) continue;
    rows.push({
      id: `github:comment:${comment.id}`,
      source: "github",
      ...githubAttribution(repo),
      kind: "issue_comment",
      actor: comment.author,
      verb: "commented on",
      object: `${repo}#${detail.number} ${detail.title}`,
      refs: pullRefs(repo, detail.number),
      at,
      meta: [
        ["pr", `${repo}#${detail.number}`],
        ["comment", comment.id],
      ],
      body: comment.body,
    });
  }
  return rows;
}
