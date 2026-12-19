import { createContext, useContext, useMemo, type MouseEvent, type ReactNode } from "react";
import { PreviewCard } from "@base-ui/react/preview-card";
import type { IssueSummary } from "../adapters/index.tsx";
import { projectForRepo, useGithubIssue, useIssues, useProjects, usePull } from "../app/queries.ts";
import { checkLabel, pullStateLabel, pullUrl, resolvePullReference, parseBarePullNumber } from "../github/pr.ts";
import { PrKey, prStateMeta } from "../ui/pr-key.tsx";
import { githubIssueUrl, issueStateLabel, issueStateTone, parseGithubIssueRef } from "../github/issues.ts";
import { IssueKeyPill } from "../ui/issue-key-pill.tsx";
import { lifecycleLabel } from "../issues/meta.tsx";
import { issueStatus } from "../issues/issue-table.ts";
import { JiraChip, JiraKeyReference, useJiraIssueIndex } from "../project/jira/JiraChip.tsx";
import { useShell } from "../shell/context.tsx";
import { Icon } from "../ui/icon.tsx";
import { StatusDot, Tip, cx } from "../ui/primitives.tsx";

import { formatReference, type ContextReference } from "./reference-syntax.ts";
export { formatReference, parseReference, REFERENCE_PATTERN, remarkReferences, referenceFromHref, type ContextReference } from "./reference-syntax.ts";

/**
 * The reference kinds a host can hand to the drawer. A Jira issue opens at its browse URL and a
 * bare key has no drawer view of its own, so neither crosses this channel: the drawer vocabulary
 * stays the Substrate and GitHub entities it can actually render.
 */
export type DrawerableReference = Exclude<ContextReference, { kind: "jira" } | { kind: "key" }>;

const OpenReference = createContext<((r: DrawerableReference) => void) | null>(null);
const ReferenceRepo = createContext<string | null>(null);

/**
 * The repository that bare `#N` references resolve against: the surface's own repository
 * (`owner/name`) when it has one, else the repository selected in the shell. GitHub numbers
 * are per repository, so a bare number must never borrow another surface's scope.
 */
export function useReferenceRepo(): string {
  const scoped = useContext(ReferenceRepo);
  const shell = useShell();
  return scoped ?? shell.repo.fullName;
}

/**
 * Lets a host decide what activating a reference does (drawer traversal, page navigation) and
 * which repository bare `#N` references belong to. Defaults: inspect in the drawer, shell repo.
 */
export function ReferenceActionsProvider({ open, repo, children }: { open: (r: DrawerableReference) => void; repo?: string; children: ReactNode }) {
  return (
    <ReferenceRepo.Provider value={repo ?? null}>
      <OpenReference.Provider value={open}>{children}</OpenReference.Provider>
    </ReferenceRepo.Provider>
  );
}

/** Issues of the current repository, addressable by flat ref and by locator. */
export function useIssueIndex() {
  const { repo } = useShell();
  const projects = useProjects();
  const issues = useIssues(projectForRepo(projects.data, repo)?.id);
  return useMemo(() => {
    const map = new Map<string, IssueSummary>();
    for (const i of issues.data ?? []) {
      map.set(i.ref, i);
      map.set(i.locator, i);
    }
    return map;
  }, [issues.data]);
}

/**
 * The one chip for a referenced entity: status, hierarchical key (flat ref dimmed), optional title.
 * Unresolved references never become dead links. Transcript PR numbers reserve a neutral slot.
 * PR references (`owner/repo#N`) render with the pull icon and open the PR drawer.
 */
export interface ReferenceChipProps {
  reference: ContextReference;
  showTitle?: boolean;
  compactPr?: boolean;
  /** Rich hover preview in running prose; other surfaces keep the existing tooltip. */
  previewIssue?: boolean;
  fallback?: string;
  /** Rendered as-is when the reference does not resolve (e.g. prose text that only looks like a key, such as UTF-8). */
  unresolved?: ReactNode;
  /** `false` renders the primary key alone; the alias moves to the tooltip (§4.5 Linked cell). */
  showAlias?: boolean;
  className?: string;
}

/** Lets a host outside Console render references without mounting the Console query/shell providers. */
const HostReferenceChip = createContext<((props: ReferenceChipProps) => ReactNode) | null>(null);

export function ReferenceHostProvider({ render, children }: { render: (props: ReferenceChipProps) => ReactNode; children: ReactNode }) {
  return <HostReferenceChip.Provider value={render}>{children}</HostReferenceChip.Provider>;
}

export function ReferenceChip(props: ReferenceChipProps) {
  const host = useContext(HostReferenceChip);
  return host ? <>{host(props)}</> : <ConsoleReferenceChip {...props} />;
}

function ConsoleReferenceChip({
  reference,
  showTitle,
  fallback,
  unresolved,
  showAlias = true,
  compactPr = false,
  previewIssue = false,
  className,
}: ReferenceChipProps) {
  if (reference.kind === "gh-issue") return <GithubIssueReferenceChip reference={reference} showTitle={showTitle} fallback={fallback} className={className} />;
  if (reference.kind === "pr") return compactPr ? <TranscriptPullReferenceChip reference={reference} fallback={fallback} className={className} /> : <PullReferenceChip reference={reference} showTitle={showTitle} fallback={fallback} className={className} />;
  if (reference.kind === "jira") return <JiraReferenceChip reference={reference} fallback={fallback} />;
  if (reference.kind === "key") {
    return <KeyReferenceChip reference={reference} showTitle={showTitle} fallback={fallback} unresolved={unresolved} showAlias={showAlias} className={className} previewIssue={previewIssue} />;
  }
  return <IssueReferenceChip reference={reference} showTitle={showTitle} fallback={fallback} unresolved={unresolved} showAlias={showAlias} className={className} previewIssue={previewIssue} />;
}


/**
 * A reference chip is an inline group: the chip itself inspects (the app convention), and the
 * GitHub arrow beside the chip opens the same reference on github.com
 * without leaving the reader without an in-app route. `Ctrl`/`⌘`-click and middle-click open
 * github.com directly, matching browser link habits.
 */
function GithubOpen({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={label}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-ink-faint outline-none hover:bg-hover hover:text-accent-ink focus-visible:bg-hover"
    >
      <Icon name="external" size="xs" />
    </a>
  );
}

/** True when the gesture means "open outside the app" rather than "inspect here". */
const openOutside = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1;

/**
 * GitHub issue chip (`owner/repo#N`). Deliberately carries the GitHub mark: a
 * repository tracker item is never an XTRM work contract (PRD §34.3).
 */
function GithubIssueReferenceChip({ reference, showTitle, fallback, className }: { reference: { kind: "gh-issue"; ref: string }; showTitle?: boolean; fallback?: string; className?: string }) {
  const shell = useShell();
  const hostOpen = useContext(OpenReference);
  const parsed = parseGithubIssueRef(reference.ref);
  const issue = useGithubIssue(parsed?.fullName ?? "", parsed?.number ?? null);
  if (!parsed) return <span className={cx("font-mono text-xs text-ink-muted", className)}>{fallback ?? reference.ref}</span>;

  const target: ContextReference = { kind: "gh-issue", ref: `${parsed.fullName}#${parsed.number}` };
  const href = issue.data?.url ?? githubIssueUrl(parsed.fullName, parsed.number);
  const title = issue.data?.title;
  const chip = (
    <span className={cx("group/ref inline-flex max-w-full min-w-0 items-center gap-0.5 align-baseline", className)}>
      <button
        type="button"
        data-reference={formatReference(target)}
        aria-label={`GitHub issue ${parsed.fullName}#${parsed.number}${title ? ` ${title}` : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          if (openOutside(e)) {
            window.open(href, "_blank", "noreferrer");
            return;
          }
          if (hostOpen) hostOpen(target);
          else shell.inspect(target);
        }}
        onAuxClick={(e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          window.open(href, "_blank", "noreferrer");
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-sm px-1 align-baseline leading-5 outline-none hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-accent/40"
      >
        {issue.data ? <StatusDot tone={issueStateTone(issue.data.state)} label={issueStateLabel(issue.data.state)} /> : <Icon name="comment" size="xs" className="shrink-0 text-ink-faint" />}
        <span className="truncate font-mono text-xs text-accent-ink">
          #{parsed.number}
          <span className="text-ink-faint"> {parsed.fullName}</span>
        </span>
        {showTitle && title && <span className="truncate text-sm text-ink">{title}</span>}
      </button>
      <GithubOpen href={href} label={`Open ${parsed.fullName}#${parsed.number} on GitHub`} />
    </span>
  );
  return !showTitle && title ? <Tip label={title}>{chip}</Tip> : chip;
}

/** Markdown-only PR identity. Metadata never changes the inline width. */
function TranscriptPullReferenceChip({ reference, fallback, className }: { reference: { kind: "pr"; ref: string }; fallback?: string; className?: string }) {
  const shell = useShell();
  const hostOpen = useContext(OpenReference);
  const repo = useReferenceRepo();
  const parsed = resolvePullReference(reference.ref, repo);
  const valid = !!parsed && Number.isSafeInteger(parsed.number) && parsed.number > 0;
  const pull = usePull(valid ? parsed!.fullName.toLowerCase() : "", valid ? parsed!.number : null);
  const bare = parseBarePullNumber(reference.ref);
  const number = valid && parsed ? parsed.number : bare;
  if (number === null || !Number.isSafeInteger(number) || number <= 0) return <>{fallback ?? reference.ref}</>;
  const compactClass = cx("inline-flex items-center gap-1 whitespace-nowrap rounded-sm px-1 align-baseline leading-5 outline-none", className);
  const key = <PrKey number={number} state={pull.data?.state ?? null} draft={pull.data?.draft} className="shrink-0" />;
  // Unknown numbers keep the exact final geometry but remain non-interactive until verified.
  if (!valid || !parsed || (bare !== null && !pull.data)) return (
    <span className={compactClass} data-pr-number={number} data-pr-state="unknown" title={valid ? "Pull request not verified" : "Repository not known"}>{key}</span>
  );
  const target: DrawerableReference = { kind: "pr", ref: `${parsed.fullName}#${parsed.number}` };
  const state = prStateMeta(pull.data?.state ?? null, pull.data?.draft);
  const inspect = () => { if (hostOpen) hostOpen(target); else shell.inspect(target); };
  return (
    <PreviewCard.Root>
      <PreviewCard.Trigger render={<a href={pullUrl(parsed.fullName, parsed.number)} target="_blank" rel="noreferrer noopener" />}
        data-reference={formatReference(target)} data-pr-number={number} data-pr-state={pull.data ? state.word.toLowerCase() : "unknown"}
        aria-label={`Pull request ${target.ref}, ${state.word}${pull.data?.title ? ", " + pull.data.title : ""}. Alt+Enter to inspect.`}
        onClick={(e) => { e.stopPropagation(); if (e.altKey) { e.preventDefault(); inspect(); } }}
        onKeyDown={(e) => { if (e.altKey && e.key === "Enter") { e.preventDefault(); e.stopPropagation(); inspect(); } }}
        className={cx(compactClass, "hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent/40")}>
        {key}
      </PreviewCard.Trigger>
      <PreviewCard.Portal>
        <PreviewCard.Positioner sideOffset={6} className="z-50">
          <PreviewCard.Popup className="flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-lg bg-raised p-3 text-xs text-ink shadow-float">
            <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate font-mono text-ink-muted">{target.ref}</span><span className={state.keyClass}>{state.word}</span></div>
            <div className="break-words text-sm font-medium">{pull.data?.title ?? "Metadata not verified"}</div>
            {pull.data?.author && <div className="text-ink-muted">{pull.data.author}</div>}
            {pull.data?.headBranch && pull.data.baseBranch && <div className="break-all font-mono text-ink-muted">{pull.data.headBranch} → {pull.data.baseBranch}</div>}
            {pull.data?.checks != null && <div className="text-ink-muted">{checkLabel(pull.data.checks)}</div>}
            <button type="button" className="self-start rounded-sm px-1 py-0.5 text-accent-ink hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent/40" onClick={(e) => { e.stopPropagation(); inspect(); }}>Inspect in Console</button>
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}

function PullReferenceChip({ reference, showTitle, fallback, className }: { reference: { kind: "pr"; ref: string }; showTitle?: boolean; fallback?: string; className?: string }) {
  const shell = useShell();
  const hostOpen = useContext(OpenReference);
  const ambientRepo = useReferenceRepo();
  const parsed = resolvePullReference(reference.ref, ambientRepo);
  const pull = usePull(parsed?.fullName ?? "", parsed?.number ?? null);
  if (!parsed) return <span className={cx("font-mono text-xs text-ink-muted", className)}>{fallback ?? reference.ref}</span>;
  // Unresolved prose stays prose, never a dead chip: a bare `#N` is a guess until the read proves
  // it is a pull request, and a wrong repository (or a backend outage) leaves plain text.
  if (!pull.data) return <>{fallback ?? reference.ref}</>;

  const href = pullUrl(parsed.fullName, parsed.number);
  const open = (e: MouseEvent) => {
    e.stopPropagation();
    if (openOutside(e)) {
      window.open(href, "_blank", "noreferrer");
      return;
    }
    const target: ContextReference = { kind: "pr", ref: parsed.fullName + "#" + parsed.number };
    if (hostOpen) hostOpen(target);
    else shell.inspect(target);
  };

  const title = pull.data?.title;
  const state = pull.data?.state;
  const chip = (
    <span className={cx("group/ref inline-flex max-w-full min-w-0 items-center gap-0.5 align-baseline", className)}>
      <button
        type="button"
        data-reference={formatReference({ kind: "pr", ref: `${parsed.fullName}#${parsed.number}` })}
        aria-label={`${parsed.fullName}#${parsed.number}${state ? ` ${pullStateLabel(state, pull.data.draft)}` : ""}${title ? ` ${title}` : ""}`}
        onClick={open}
        onAuxClick={(e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          window.open(href, "_blank", "noreferrer");
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-sm px-1 align-baseline leading-5 outline-none hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-accent/40"
      >
        <PrKey number={parsed.number} state={state ?? null} draft={pull.data.draft} glyph={false} className="shrink-0" />
        {/* Truncation order (2026-11-26 ruling): the key is never cut, the repository is cut first,
            the title last — the repository is almost always this surface's own repo. */}
        <span className="min-w-0 shrink-[4] truncate font-mono text-xs text-ink-faint">{parsed.fullName}</span>
        {title && (
          <span className={cx("min-w-0 shrink truncate text-ink", showTitle ? "text-sm" : "text-xs text-ink-muted")} data-testid="pr-chip-title">
            {title}
          </span>
        )}
      </button>
      <GithubOpen href={href} label={`Open ${parsed.fullName}#${parsed.number} on GitHub`} />
    </span>
  );
  if (!showTitle && title && state) return <Tip label={`${title} · ${pullStateLabel(state, pull.data?.draft ?? false)}`}>{chip}</Tip>;
  return chip;
}

function IssueReferenceChip({
  reference,
  showTitle,
  fallback,
  unresolved,
  className,
  previewIssue = false,
}: {
  reference: { kind: "issue"; ref: string };
  showTitle?: boolean;
  fallback?: string;
  unresolved?: ReactNode;
  showAlias?: boolean;
  className?: string;
  previewIssue?: boolean;
}) {
  const index = useIssueIndex();
  const shell = useShell();
  const hostOpen = useContext(OpenReference);
  const issue = index.get(reference.ref);
  if (!issue && unresolved !== undefined) return <>{unresolved}</>;
  if (!issue) return <span className={cx("font-mono text-xs text-ink-muted", className)}>{fallback ?? reference.ref}</span>;

  const open = (e: MouseEvent) => {
    e.stopPropagation();
    const target: ContextReference = { kind: "issue", ref: issue.ref };
    if (hostOpen) hostOpen(target);
    else shell.inspect(target);
  };

  const chip = (
    <button
      type="button"
      data-reference={formatReference({ kind: "issue", ref: issue.ref })}
      aria-label={`${issue.locator ?? issue.ref} ${issue.title}`}
      onClick={open}
      onDoubleClick={(e) => e.stopPropagation()}
      className={cx(
        "inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-sm px-1 align-baseline leading-5 outline-none hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-accent/40",
        className,
      )}
    >
      <IssueKeyPill locator={issue.locator} humanRef={issue.ref} className="shrink-0" />
      {showTitle && <span className={cx("min-w-0 truncate text-sm", issue.lifecycle === "open" ? "text-ink" : "text-ink-muted")}>{issue.title}</span>}
    </button>
  );
  if (previewIssue) {
    const status = issueStatus(issue);
    const facts = [issue.kind, issue.priority != null ? `P${issue.priority}` : null, issue.scrutiny, `rev ${issue.revision}`].filter(Boolean);
    return <PreviewCard.Root>
      <PreviewCard.Trigger render={chip} />
      <PreviewCard.Portal>
        <PreviewCard.Positioner sideOffset={6} className="z-50">
          <PreviewCard.Popup data-substrate-preview="" className="flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2 rounded-lg bg-raised p-3 text-xs text-ink shadow-float">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-ink-muted">{issue.locator || issue.ref}</span>
              <span className="flex shrink-0 items-center gap-1"><Icon name={status.icon} size="micro" />{status.label}</span>
            </div>
            <div className="break-words text-sm font-medium">{issue.title}</div>
            {issue.locator && issue.locator !== issue.ref && <div className="font-mono text-ink-muted">{issue.ref}</div>}
            {facts.length > 0 && <div className="break-words text-ink-muted">{facts.join(" · ")}</div>}
            {issue.parentRef && <div className="break-words text-ink-muted">Parent: <span className="font-mono">{issue.parentLocator || issue.parentRef}</span></div>}
            {issue.blockedBy.length > 0 && <div className="break-words text-ink-muted">Blocked by: <span className="font-mono">{issue.blockedBy.join(", ")}</span></div>}
            {issue.childCount > 0 && <div className="text-ink-muted">{issue.childrenDone}/{issue.childCount} children complete</div>}
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>;
  }
  // The pill always carries the flat ref, so the tooltip never repeats it.
  // No status dot (2026-11-25 ruling): the lifecycle lives in the tooltip instead.
  // The tooltip wrapper is a flex item in every relations row, so it has to be shrinkable: a bare
  // `<span title>` computes `min-width: auto` and cannot shrink below its chip, which overflows the
  // inspector drawer horizontally instead of ellipsising the title.
  return showTitle ? (
    <span title={lifecycleLabel(issue.lifecycle)} className="inline-flex min-w-0 max-w-full">
      {chip}
    </span>
  ) : (
    <Tip label={`${issue.title} · ${lifecycleLabel(issue.lifecycle)}`}>{chip}</Tip>
  );
}

/**
 * A forced `@jira:KEY-123` reference (ADR-002 D6). The explicit provider is final: this never
 * falls back to the Substrate index, and a key that does not resolve inside the bound project
 * stays the author's prose instead of becoming a chip.
 */
function JiraReferenceChip({ reference, fallback }: { reference: { kind: "jira"; ref: string }; fallback?: string }) {
  const repo = useReferenceRepo();
  return <JiraKeyReference repo={repo} jiraKey={reference.ref} fallback={fallback ?? formatReference(reference)} />;
}

/**
 * A bare key in prose: Substrate first, then the repository's bound Jira project, then prose.
 * The Substrate read is the authority, so a key that exists there never borrows the Jira chip,
 * and the Jira page is read only after Substrate came back empty.
 */
function KeyReferenceChip({
  reference,
  showTitle,
  fallback,
  unresolved,
  showAlias = true,
  className,
  previewIssue = false,
}: {
  reference: { kind: "key"; ref: string };
  showTitle?: boolean;
  fallback?: string;
  unresolved?: ReactNode;
  showAlias?: boolean;
  className?: string;
  previewIssue?: boolean;
}) {
  const index = useIssueIndex();
  const repo = useReferenceRepo();
  const issue = index.get(reference.ref);
  const jira = useJiraIssueIndex(repo, issue === undefined);
  if (issue) {
    return (
      <IssueReferenceChip
        reference={{ kind: "issue", ref: issue.ref }}
        showTitle={showTitle}
        fallback={fallback}
        showAlias={showAlias}
        className={className}
        previewIssue={previewIssue}
      />
    );
  }
  const bound = jira.byKey.get(reference.ref);
  if (bound !== undefined) return <JiraChip issue={bound} />;
  if (unresolved !== undefined) return <>{unresolved}</>;
  return <span className={cx("font-mono text-xs text-ink-muted", className)}>{fallback ?? reference.ref}</span>;
}
