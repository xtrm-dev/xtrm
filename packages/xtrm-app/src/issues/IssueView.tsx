import type { ReactNode } from "react";
import { useCallback } from "react";
import type { IssueDetail } from "../adapters/index.tsx";
import { useAdapters } from "../adapters/index.tsx";
import { useJiraBinding } from "../app/queries.ts";
import { JiraChip, useJiraIssueIndex } from "../project/jira/JiraChip.tsx";
import { useShell } from "../shell/context.tsx";
import { useIssueActions } from "./actions.ts";
import { IssueViewBody, type IssueJiraRow, type IssueViewBodyProps, type Nav } from "./IssueViewBody.tsx";

const useJiraRow = (issueRef: string, repo: string): IssueJiraRow => {
  const binding = useJiraBinding(repo);
  const bound = binding.data?.configured === true;
  const index = useJiraIssueIndex(repo, bound);
  const jira = index.byIssueRef.get(issueRef);
  if (!bound || jira === undefined) return null;
  return ["Jira", <JiraChip issue={jira} showStatusText />];
};

/** Console entry point: owns queries, mutations, journal paging and Jira; the body is presentational. */
export function IssueView({ issue, canWrite, variant, nav }: { issue: IssueDetail; canWrite: boolean; variant: IssueViewBodyProps["variant"]; nav: Nav }) {
  const actions = useIssueActions(issue);
  const { substrate } = useAdapters();
  const loadOlderJournal = useCallback((before: number) => substrate.readJournal(issue.ref, { before }), [substrate, issue.ref]);
  const { repo } = useShell();
  const jira = useJiraRow(issue.ref, repo.fullName);
  return (
    <IssueViewBody
      issue={issue}
      canWrite={canWrite}
      variant={variant}
      nav={nav}
      actions={actions}
      loadOlderJournal={loadOlderJournal}
      jira={jira}
      repo={repo.fullName}
    />
  );
}
