import type { IssueDetail, PullRequestDetail, CheckState, ReviewState, PullDetailSection } from "../adapters/types.ts";

/** Shared read-only field model; the hosts keep their own surface, actions and navigation. */
export function issueContractFacts(issue: Pick<IssueDetail, "contract">) {
  const c = issue.contract;
  return [
    { key: "problem", label: "Problem", lines: c.problem ? [c.problem] : [], prose: true },
    { key: "success", label: "Success", lines: c.success ? [c.success] : [], prose: true },
    { key: "scope", label: "Scope", lines: c.scope, prose: false },
    { key: "nonGoals", label: "Non-goals", lines: c.nonGoals, prose: false },
    { key: "constraints", label: "Constraints", lines: c.constraints, prose: false },
    { key: "validation", label: "Validation", lines: c.validation.map(v => v.text), prose: false },
    { key: "output", label: "Output", lines: c.output.map(v => v.text), prose: false },
    { key: "references", label: "References", lines: c.references, prose: false },
  ] as const;
}

export function pullBranchFact(p: Pick<PullRequestDetail, "headBranch" | "baseBranch">): string {
  return `${p.headBranch ?? "unknown"} → ${p.baseBranch ?? "unknown"}`;
}

export function pullCommitFact(p: Pick<PullRequestDetail, "commits">): string {
  return p.commits === null ? "commits unknown" : `${p.commits} commits`;
}

export function mergeableText(mergeable: boolean | null, mergeableState: string | null): string | null {
  if (!mergeableState) return null;
  if (mergeable === false) return `conflicts · ${mergeableState}`;
  if (mergeable === true) return `mergeable · ${mergeableState}`;
  return `unknown · ${mergeableState}`;
}

/**
 * The conversation merges issue comments, reviews and review comments, so a
 * failed fetch of any of the three leaves it incomplete: the drawer says
 * unavailable rather than "No conversation yet." (XTRM-857, F1).
 */
export function conversationUnavailable(sections: readonly PullDetailSection[]): boolean {
  return sections.some((section) => section === "comments" || section === "reviews" || section === "review_comments");
}

export function checkLabel(state: CheckState | null): string {
  switch (state) {
    case null:
      return "checks unknown";
    case "passing":
      return "checks passing";
    case "failing":
      return "checks failing";
    case "pending":
      return "checks pending";
    case "none":
      return "no checks";
  }
}

export function reviewLabel(state: ReviewState | null): string {
  switch (state) {
    case null:
      return "unknown";
    case "approved":
      return "approved";
    case "changes_requested":
      return "changes requested";
    case "commented":
      return "commented";
    case "pending":
      return "review pending";
    case "none":
      return "no reviews";
  }
}

