import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useIsFetching } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { projectForRepo, useActivityFeed, useProjects, useRepos } from "../app/queries.ts";
import { JournalBody } from "../issues/IssueJournal.tsx";
import { ReferenceActionsProvider, ReferenceChip, formatReference, type ContextReference, type DrawerableReference } from "../refs/references.tsx";
import { useShell } from "../shell/context.tsx";
import { Badge, type BadgeTone } from "../ui/badge.tsx";
import { Icon, type IconName } from "../ui/icon.tsx";
import { RowAction } from "../ui/row-action.tsx";
import { KeyChip, ListRow } from "../ui/list-row.tsx";
import { EmptyState, ErrorState, LoadingState, Row, SurfaceToolbar, cx, relativeTime } from "../ui/primitives.tsx";
import { ListFilter, ToolbarButton, ToolbarTabs } from "../ui/toolbar.tsx";
import { VirtualList } from "../ui/virtual-list.tsx";
import { activityCounts, filterActivity, mergeActivity, type ActivityFilters, type ActivityTimePreset, type ActivityTypeGroup } from "../activity/merge.ts";
import type { Repo, SubstrateProject } from "../adapters/types.ts";
import type { ActivityRefKind, ActivityRow, ActivitySource, ScopedActivitySourceState } from "../activity/types.ts";
import { pullUrl } from "../github/pr.ts";
import { githubIssueUrl } from "../github/issues.ts";
import { MultiSelectControl, TimePresetControl, type ScopeOption, type ScopeOptionGroup } from "./ActivityScopeControls.tsx";

/**
 * The feed's vocabulary. Each kind gets a short name, a glyph, and — only where the event
 * changes the state of work — a solid chip. Everything else is the dim chip, because a feed
 * that colours every row has no emphasis left.
 */
type KindStyle = { label: string; glyph: IconName; tone?: BadgeTone };

const KIND: Record<string, KindStyle> = {
  "journal.note": { label: "note", glyph: "comment" },
  "journal.finding": { label: "finding", glyph: "search" },
  "journal.decision": { label: "decision", glyph: "decision" },
  "journal.blocker": { label: "blocker", glyph: "alert", tone: "danger" },
  "journal.milestone": { label: "milestone", glyph: "release" },
  "journal.handoff": { label: "handoff", glyph: "forward" },
  "journal.result": { label: "result", glyph: "done", tone: "success" },
  "journal.checkpoint": { label: "checkpoint", glyph: "pin" },
  "journal.compaction": { label: "compaction", glyph: "work" },
  "journal.cancel": { label: "cancelled", glyph: "close" },
  "journal.unreadable": { label: "unreadable", glyph: "alert", tone: "danger" },
  "pr.opened": { label: "PR opened", glyph: "pull", tone: "accent" },
  "pr.merged": { label: "PR merged", glyph: "merge", tone: "accent" },
  "pr.closed": { label: "PR closed", glyph: "pullClosed", tone: "neutral" },
  "pr.draft": { label: "PR draft", glyph: "pullDraft", tone: "neutral" },
  "issue.opened": { label: "issue opened", glyph: "issues", tone: "accent" },
  "issue.closed": { label: "issue closed", glyph: "issues", tone: "success" },
  "review.approved": { label: "approved", glyph: "check", tone: "success" },
  "review.changes_requested": { label: "changes requested", glyph: "alert", tone: "danger" },
  "review.commented": { label: "reviewed", glyph: "comment" },
  issue_comment: { label: "comment", glyph: "comment" },
  // A push is one row per push, not per commit (XTRM-757 reversed 2026-11-26): the branch is the
  // reference and the commit count is metadata. The `commit` kind left with the git source.
  push: { label: "push", glyph: "commit" },
  // Releases ride the events feed as ReleaseEvent; CreateEvent and DeleteEvent stay excluded.
  release: { label: "release", glyph: "release" },
};

/** A kind the loaders have grown but this map has not: keeps the event, names it plainly. */
function styleOf(kind: string): KindStyle {
  const known = KIND[kind];
  if (known !== undefined) return known;
  const family = kind.startsWith("pr.") ? "pull" : kind.startsWith("review.") ? "comment" : kind.startsWith("issue") ? "issues" : "comment";
  return { label: kind, glyph: family };
}

const DAY_LABEL = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const DAY_FULL = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
const ZONE_NAME = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" });

function localDayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function localZoneName(at: number): string {
  return ZONE_NAME.formatToParts(new Date(at)).find((part) => part.type === "timeZoneName")?.value ?? "";
}

function daySeparator(at: number, now: number): { label: string; zone: string; title: string } {
  const date = new Date(at);
  const todayKey = localDayKey(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayKey = localDayKey(yesterday.getTime());
  const key = localDayKey(at);
  const label = key === todayKey ? "Today" : key === yesterdayKey ? "Yesterday" : DAY_LABEL.format(date);
  return { label, zone: localZoneName(at), title: DAY_FULL.format(date) };
}

function formatClock(at: number): string {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

function exactUtc(at: number): string {
  return new Date(at).toISOString();
}

function targetOf(row: ActivityRow): ContextReference | null {
  const github = row.source === "github";
  const link = row.refs.find((ref) => ref.kind === "pr" || ref.kind === "gh-issue");
  const issue = row.refs.find((ref) => ref.kind === "issue");
  if (github && link !== undefined) return { kind: link.kind === "pr" ? "pr" : "gh-issue", ref: link.ref };
  if (!github && issue !== undefined) return { kind: "issue", ref: issue.ref };
  return null;
}

function referenceKeyAndTitle(row: ActivityRow, reference: ContextReference): { key: string; title: string } {
  if (reference.kind === "issue") {
    const dashPrefix = `${reference.ref} — `;
    const spacePrefix = `${reference.ref} `;
    const title = row.object.startsWith(dashPrefix)
      ? row.object.slice(dashPrefix.length)
      : row.object.startsWith(spacePrefix)
        ? row.object.slice(spacePrefix.length)
        : row.object === reference.ref
          ? ""
          : row.object;
    return { key: reference.ref, title };
  }
  const hash = reference.ref.lastIndexOf("#");
  const key = hash >= 0 ? `#${reference.ref.slice(hash + 1)}` : reference.ref;
  const prefix = `${reference.ref} `;
  const title = row.object.startsWith(prefix) ? row.object.slice(prefix.length) : row.object;
  return { key, title };
}

function ExpandButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={open ? "Hide the entry body" : "Show the entry body"}
      data-testid="activity-expand"
      onClick={(event) => {
        // The row inspects; the chevron only opens the body.
        event.stopPropagation();
        onToggle();
      }}
      onKeyDown={(event) => {
        if (event.key === " " || event.key === "Enter") event.stopPropagation();
      }}
      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-ink-faint outline-none hover:text-ink focus-visible:bg-hover focus-visible:text-ink"
    >
      <Icon name={open ? "chevronDown" : "chevronRight"} size="micro" />
    </button>
  );
}

function RowActions({ row, href }: { row: ActivityRow; href: string | null }) {
  return (
    <>
      {href !== null && <RowAction icon="external" label="Open on GitHub" onAct={() => void window.open(href, "_blank", "noreferrer")} />}
      <RowAction
        icon="copy"
        label="Copy reference"
        doneLabel="Copied"
        failLabel="Copy failed"
        onAct={() => navigator.clipboard?.writeText(row.refs[0]?.ref ?? row.id)}
      />
    </>
  );
}

function rowKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, open: boolean, expandable: boolean, onToggle?: () => void) {
  if (!expandable || onToggle === undefined) return;
  if (event.key === "ArrowRight" && !open) {
    event.preventDefault();
    onToggle();
  } else if (event.key === "ArrowLeft" && open) {
    event.preventDefault();
    onToggle();
  }
}

/**
 * One event. The line is `<glyph><chip><actor> <verb> <link>`: a GitHub event names its target once, in
 * the reference chip that carries the number and the title, so the event is not reported twice. The body
 * of a journal event opens underneath — through `JournalBody`, the very renderer the inspector uses, so
 * there is one renderer for an entry's body and not two that can drift.
 */
function FeedRow({
  row,
  open,
  onToggle,
  onInspect,
  onOpen,
  href,
}: {
  row: ActivityRow;
  open: boolean;
  onToggle: () => void;
  onInspect?: () => void;
  onOpen?: () => void;
  href: string | null;
}) {
  const style = styleOf(row.kind);
  const github = row.source === "github";
  // GitHub events point at the pull request or tracker issue; a Substrate event points at the work
  // issue it was recorded on, whose chip already carries the key and the title.
  const target = targetOf(row);
  const expandable = row.body !== null;
  return (
    <div className="flex flex-col">
      <ListRow
        testId="activity-row"
        className="h-row"
        onActivate={onInspect}
        onDoubleClick={onOpen}
        onKeyDown={(event) => rowKeyDown(event, open, expandable, onToggle)}
        leading={
          <>
            {expandable ? (
              <ExpandButton open={open} onToggle={onToggle} />
            ) : (
              <span aria-hidden className="size-3.5 shrink-0" />
            )}
            {/* The chip names the event. The glyph only survives where it adds a signal the chip
                cannot: the danger tone. Anywhere else it repeats the chip and eats row width. */}
            {style.tone === "danger" && (
              <Icon name={style.glyph} size="xs" className="shrink-0 text-danger" />
            )}
            {/* The chip names the event; only a state change of real work earns a solid fill. */}
            <Badge size="xs" tone={style.tone ?? "neutral"} variant={style.tone === undefined ? "tint" : "solid"}>
              {style.label}
            </Badge>
          </>
        }
        titleClassName="flex min-w-0 items-center gap-2"
        title={
          <>
            {/* The actor is an entity, not filler: it keeps its full width and never ellipsises. The
                target behind it gives up width instead. */}
            {row.actor !== null && <span className="shrink-0 whitespace-nowrap text-ink-muted">{row.actor}</span>}
            <span className="shrink-0 whitespace-nowrap text-ink-muted">{!github && target !== null ? `${row.verb} on` : row.verb}</span>
            {target !== null ? (
              // The event names its target once, and only the target's title truncates: the key inside
              // the chip is shrink-0, so a narrow row ellipsises the title and keeps the key readable.
              <span className="flex min-w-0 flex-1 items-center overflow-hidden" data-testid="activity-target">
                {/* One key, not the locator plus its alias: the alias belongs in the tooltip. */}
                <ReferenceChip reference={target} showTitle={target.kind === "issue"} showAlias={false} />
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate text-ink">{row.object}</span>
            )}
          </>
        }
        trailing={
          <>
            {target === null && row.refs.length > 0 && (
              <span className="hidden min-w-0 items-center gap-1.5 overflow-hidden lg:flex" data-testid="activity-refs">
                {row.refs.map((r) =>
                  r.kind === "issue" || r.kind === "pr" || r.kind === "gh-issue" ? (
                    <ReferenceChip key={`${r.kind}:${r.ref}`} reference={{ kind: r.kind, ref: r.ref }} showAlias={false} />
                  ) : (
                    <span key={`${r.kind}:${r.ref}`} className="truncate font-mono text-xs text-ink-faint">
                      {r.ref}
                    </span>
                  ),
                )}
              </span>
            )}
            <span className="w-10 text-right text-xs text-ink-faint tabular">{relativeTime(row.at)}</span>
          </>
        }
        actions={<RowActions row={row} href={href} />}
      />
      {open && row.body !== null && (
        <div data-testid="activity-body" className="pb-3 pl-5 pr-3">
          <JournalBody text={row.body} />
        </div>
      )}
    </div>
  );
}

function GlobalTarget({ row, target, onInspect }: { row: ActivityRow; target: ContextReference | null; onInspect?: () => void }) {
  if (target === null) return <span className="min-w-0 flex-1 truncate text-ink">{row.object}</span>;
  const { key, title } = referenceKeyAndTitle(row, target);
  const kindLabel = target.kind === "issue" ? "Issue" : target.kind === "pr" ? "Pull request" : "GitHub issue";
  return (
    <button
      type="button"
      data-reference={formatReference(target)}
      title={title === "" ? target.ref : `${target.ref} ${title}`}
      aria-label={title === "" ? `${kindLabel} ${target.ref}` : `${kindLabel} ${target.ref}: ${title}`}
      onClick={(event) => {
        event.stopPropagation();
        onInspect?.();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
      className="flex min-w-0 max-w-full flex-1 items-center gap-1.5 rounded-sm text-left outline-none focus-visible:bg-hover"
    >
      {/* The key is an address: it never ellipsises; the title gives up the width instead. */}
      <KeyChip className="shrink-0 text-ink-muted">{key}</KeyChip>
      {title !== "" && <span className="min-w-0 truncate text-ink">{title}</span>}
    </button>
  );
}

function RepoLabel({ repository }: { repository: string | null }) {
  const slash = repository === null ? -1 : repository.indexOf("/");
  const owner = repository !== null && slash > 0 ? `${repository.slice(0, slash)}/` : "";
  const name = repository === null ? "—" : repository.slice(owner.length);
  return (
    <span
      data-testid="activity-repo"
      title={repository ?? undefined}
      aria-label={repository === null ? undefined : `Repository ${repository}`}
      className="min-w-0 truncate text-xs"
    >
      <span className="text-ink-faint">{owner}</span>
      <span className="text-ink">{name}</span>
    </span>
  );
}

/**
 * Scoped global Activity row: fixed event/time/repository anchors over the
 * shared Row primitive. Below 820px container width the same facts move to a
 * two-line 48px form instead of hiding anything or scrolling sideways.
 */
function GlobalFeedRow({
  row,
  open,
  onToggle,
  onInspect,
  onOpen,
  href,
  density,
}: {
  row: ActivityRow;
  open: boolean;
  onToggle: () => void;
  onInspect?: () => void;
  onOpen?: () => void;
  href: string | null;
  density: "wide" | "narrow";
}) {
  const style = styleOf(row.kind);
  const target = targetOf(row);
  const expandable = row.body !== null;
  const iso = exactUtc(row.at);
  const clock = formatClock(row.at);
  const time = (
    <time
      dateTime={iso}
      data-utc={iso}
      title={`${iso} UTC`}
      aria-label={`${clock} local time, ${iso} UTC`}
      className="shrink-0 text-xs text-ink-faint tabular"
    >
      {clock}
    </time>
  );
  const expandSlot = (
    <span className="flex size-4 shrink-0 items-center justify-center">
      {expandable ? <ExpandButton open={open} onToggle={onToggle} /> : <span aria-hidden className="size-3.5 shrink-0" />}
    </span>
  );
  const badge = (
    <Badge size="xs" tone={style.tone ?? "neutral"} variant={style.tone === undefined ? "tint" : "solid"}>
      {style.label}
    </Badge>
  );
  const targetContent = <GlobalTarget row={row} target={target} onInspect={onInspect} />;
  const body =
    density === "wide" ? (
      <div className="grid h-full w-full min-w-0 grid-cols-[1rem_4.5rem_8rem_10rem_minmax(0,1fr)_7rem] items-center gap-2 pl-3 pr-3">
        {expandSlot}
        {time}
        <span data-testid="activity-kind" className="flex w-full min-w-0 items-center overflow-hidden">
          {badge}
        </span>
        <RepoLabel repository={row.repository} />
        <span data-testid="activity-target" className="flex min-w-0 items-center overflow-hidden">
          {targetContent}
        </span>
        <span
          data-testid="activity-actor"
          title={row.actor ?? undefined}
          aria-label={row.actor === null ? undefined : `Actor ${row.actor}`}
          className="min-w-0 truncate text-xs text-ink-muted"
        >
          {row.actor ?? ""}
        </span>
      </div>
    ) : (
      <div className="flex h-full w-full min-w-0 flex-col justify-center gap-0.5 pl-3 pr-3">
        <div className="flex min-w-0 items-center gap-2">
          {expandSlot}
          <span data-testid="activity-kind" className="flex shrink-0 items-center">
            {badge}
          </span>
          <span data-testid="activity-target" className="flex min-w-0 flex-1 items-center overflow-hidden">
            {targetContent}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2 pl-6">
          {time}
          <RepoLabel repository={row.repository} />
          {row.actor !== null && (
            <span
              data-testid="activity-actor"
              title={row.actor}
              aria-label={`Actor ${row.actor}`}
              className="min-w-0 flex-1 truncate text-xs text-ink-muted"
            >
              {row.actor}
            </span>
          )}
        </div>
      </div>
    );
  return (
    <div className="flex flex-col">
      <Row
        density="table"
        data-testid="activity-row"
        data-activity-layout={density}
        className={density === "wide" ? "h-row" : "h-row-tall"}
        onActivate={onInspect}
        onDoubleClick={onOpen}
        onKeyDown={(event) => rowKeyDown(event, open, expandable, onToggle)}
        actions={
          // Fixed two-button width (2 x 20px + 4px gap), end-aligned: rows with a
          // GitHub href render two actions, others one — reserving the full width
          // always keeps the actor column anchored at the same x on every row.
          <span data-testid="activity-row-actions" className="flex w-11 shrink-0 items-center justify-end gap-1">
            <RowActions row={row} href={href} />
          </span>
        }
      >
        {body}
      </Row>
      {open && row.body !== null && (
        <div data-testid="activity-body" className="pb-3 pl-5 pr-3">
          <JournalBody text={row.body} />
        </div>
      )}
    </div>
  );
}

const SOURCE_LABEL: Record<ActivitySource, string> = { substrate: "Substrate", github: "GitHub", jira: "Jira" };

/** The references the inspector can open; a bare branch or path stays text. */
const OPENABLE = new Set<ActivityRefKind>(["issue", "pr", "gh-issue", "commit"]);

export type ActivitySurfaceScope = { kind: "global" } | { kind: "repository"; repository: string };

/**
 * Global Activity loads at most this many repository scopes at once. Twelve keeps
 * a worst-case refresh at 144 adapter calls (12 scopes x (11 GitHub calls + 1
 * Substrate read)). Combined with the four-query concurrency bound in
 * useActivityFeed, at most 4 query functions run at once (at most 12 simultaneous
 * adapter reads, since each GitHub load opens three list reads in parallel).
 * Excess scopes are never silently dropped: a visible notice states the truncation,
 * and narrowing the owner/repository filters lets the operator load any tracked
 * repository.
 */
export const MAX_GLOBAL_ACTIVITY_SCOPES = 12;

export const ACTIVITY_TYPE_GROUPS = [
  { value: "pr", label: "Pull requests" },
  { value: "review", label: "Reviews" },
  { value: "issue", label: "Issues" },
  { value: "push", label: "Pushes/releases" },
  { value: "journal", label: "Substrate journal" },
] as const satisfies ReadonlyArray<{ value: ActivityTypeGroup; label: string }>;

const SUPPORTED_TYPE_GROUPS = new Set<string>(ACTIVITY_TYPE_GROUPS.map((group) => group.value));
const ACTIVITY_TIME_PRESETS = ["24h", "7d", "30d", "all"] as const;
const ACTIVITY_STORAGE_KEY = "xtrm.console.activity.v1";
const ACTIVITY_TIME_LABEL: Record<ActivityTimePreset, string> = { "24h": "Last 24h", "7d": "Last 7d", "30d": "Last 30d", all: "All available" };
const ACTIVITY_FILTER_KEYS = ["owner", "repository", "type", "time"] as const;
const ACTIVITY_FILTER_ALIASES = {
  owner: ["owner", "owners"],
  repository: ["repository", "repositories", "repo", "repos"],
  type: ["type", "types"],
  time: ["time"],
} as const;

export interface ActivitySearch {
  owner?: string[];
  repository?: string[];
  type?: ActivityTypeGroup[];
  time?: ActivityTimePreset;
}

function ownSearchValue(search: Record<string, unknown>, names: readonly string[]): { present: boolean; value: unknown } {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(search, name)) return { present: true, value: search[name] };
  }
  return { present: false, value: undefined };
}

function parseList(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "");
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

function parseTypes(value: unknown): ActivityTypeGroup[] {
  return parseList(value).filter((value): value is ActivityTypeGroup => SUPPORTED_TYPE_GROUPS.has(value));
}

function parseTimePreset(value: unknown): ActivityTimePreset {
  return typeof value === "string" && (ACTIVITY_TIME_PRESETS as readonly string[]).includes(value) ? (value as ActivityTimePreset) : "24h";
}

/** Route search validation: only supported filter shapes survive; explicit empty arrays stay explicit. */
export function validateActivitySearch(search: Record<string, unknown>): ActivitySearch {
  const result: ActivitySearch = {};
  const owner = ownSearchValue(search, ACTIVITY_FILTER_ALIASES.owner);
  if (owner.present) result.owner = parseList(owner.value);
  const repository = ownSearchValue(search, ACTIVITY_FILTER_ALIASES.repository);
  if (repository.present) result.repository = parseList(repository.value);
  const type = ownSearchValue(search, ACTIVITY_FILTER_ALIASES.type);
  if (type.present) result.type = parseTypes(type.value);
  const time = ownSearchValue(search, ACTIVITY_FILTER_ALIASES.time);
  if (time.present) result.time = parseTimePreset(time.value);
  return result;
}

interface EffectiveFilters {
  owners: string[] | null;
  repositories: string[] | null;
  types: ActivityTypeGroup[] | null;
  time: ActivityTimePreset;
}

const DEFAULT_FILTERS: EffectiveFilters = { owners: null, repositories: null, types: null, time: "24h" };

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b);
}

interface ProjectAttribution {
  projectByRepository: ReadonlyMap<string, string>;
  attributedByExcludedRepository: ReadonlyMap<string, string>;
}

function repositoryFromFullName(fullName: string): Repo {
  const slash = fullName.indexOf("/");
  const owner = slash > 0 ? fullName.slice(0, slash) : "";
  const name = slash >= 0 ? fullName.slice(slash + 1) : fullName;
  return { fullName, displayName: name, owner, name, lastPolledAt: null };
}

/**
 * Resolve Substrate project attribution across tracked repositories. A project
 * mapped by several repositories gets exactly one attributed repository: the
 * shell-selected repository when it maps there, otherwise the lexicographically
 * first fullName. Other mappings are excluded so rows are never stamped with
 * two repositories.
 */
function buildProjectAttribution(
  projects: SubstrateProject[] | undefined,
  trackedRepositories: readonly Repo[],
  shellRepository: string,
  scopedRepository: string | null,
): ProjectAttribution {
  const projectByRepository = new Map<string, string>();
  const attributedByExcludedRepository = new Map<string, string>();
  if (projects === undefined) return { projectByRepository, attributedByExcludedRepository };

  const candidates = new Map<string, Repo>();
  for (const tracked of trackedRepositories) candidates.set(tracked.fullName.toLowerCase(), tracked);
  if (scopedRepository !== null && !candidates.has(scopedRepository.toLowerCase())) {
    candidates.set(scopedRepository.toLowerCase(), repositoryFromFullName(scopedRepository));
  }

  const repositoriesByProject = new Map<string, Repo[]>();
  for (const candidate of candidates.values()) {
    const project = projectForRepo(projects, candidate);
    if (project === null) continue;
    const mapped = repositoriesByProject.get(project.id) ?? [];
    mapped.push(candidate);
    repositoriesByProject.set(project.id, mapped);
  }

  const shellLower = shellRepository.toLowerCase();
  for (const [projectId, mapped] of repositoriesByProject) {
    const shellMatch = mapped.find((repository) => repository.fullName.toLowerCase() === shellLower);
    const attributed =
      shellMatch ??
      mapped.reduce((first, repository) => (compareStrings(repository.fullName, first.fullName) < 0 ? repository : first));
    for (const repository of mapped) {
      const key = repository.fullName.toLowerCase();
      if (repository === attributed) projectByRepository.set(key, projectId);
      else attributedByExcludedRepository.set(key, attributed.fullName);
    }
  }
  return { projectByRepository, attributedByExcludedRepository };
}

function excludedRepositoryAttributions(
  attribution: ProjectAttribution,
  repositories: readonly string[],
): Array<{ repository: string; attributedRepository: string }> {
  const excluded: Array<{ repository: string; attributedRepository: string }> = [];
  for (const repository of repositories) {
    const attributedRepository = attribution.attributedByExcludedRepository.get(repository.toLowerCase());
    if (attributedRepository !== undefined) excluded.push({ repository, attributedRepository });
  }
  return excluded;
}

function normalizeFilters(raw: ActivitySearch | null, accessibleRepos: readonly { fullName: string; owner: string }[]): EffectiveFilters {
  if (raw === null) return DEFAULT_FILTERS;
  const ownerByLower = new Map(accessibleRepos.map((repo) => [repo.owner.toLowerCase(), repo.owner]));
  const repoByLower = new Map(accessibleRepos.map((repo) => [repo.fullName.toLowerCase(), repo.fullName]));
  let owners: string[] | null = null;
  if (raw.owner !== undefined) {
    const values = new Set<string>();
    for (const value of raw.owner) {
      const canonical = ownerByLower.get(value.toLowerCase());
      if (canonical !== undefined) values.add(canonical);
    }
    owners = [...values].sort(compareStrings);
  }
  let repositories: string[] | null = null;
  if (raw.repository !== undefined) {
    const values = new Set<string>();
    for (const value of raw.repository) {
      const canonical = repoByLower.get(value.toLowerCase());
      if (canonical !== undefined) values.add(canonical);
    }
    repositories = [...values].sort(compareStrings);
  }
  if (repositories !== null && owners !== null) {
    const allowedOwners = new Set(owners.map((owner) => owner.toLowerCase()));
    repositories = repositories.filter((repository) => allowedOwners.has(repository.slice(0, repository.indexOf("/")).toLowerCase()));
  }
  let types: ActivityTypeGroup[] | null = null;
  if (raw.type !== undefined) {
    const values = new Set<ActivityTypeGroup>();
    for (const value of raw.type) if (SUPPORTED_TYPE_GROUPS.has(value)) values.add(value);
    types = ACTIVITY_TYPE_GROUPS.map((group) => group.value).filter((value) => values.has(value));
  }
  const time = raw.time === undefined ? "24h" : parseTimePreset(raw.time);
  return { owners, repositories, types, time };
}

/**
 * True when normalization would drop nothing from `raw`: every owner,
 * repository and type value still exists and no owner filter excludes a
 * selected repository. The persistence effect writes only lossless states,
 * so a degraded URL (stale IDs normalized to an explicit empty selection)
 * never overwrites the last valid stored filters.
 */
function activitySearchIsLossless(
  raw: ActivitySearch | null,
  accessibleRepos: readonly { fullName: string; owner: string }[],
): boolean {
  if (raw === null) return true;
  const ownerLower = new Set(accessibleRepos.map((repo) => repo.owner.toLowerCase()));
  const repoLower = new Set(accessibleRepos.map((repo) => repo.fullName.toLowerCase()));
  if (raw.owner?.some((value) => !ownerLower.has(value.toLowerCase()))) return false;
  if (raw.repository?.some((value) => !repoLower.has(value.toLowerCase()))) return false;
  if (raw.owner !== undefined && raw.repository !== undefined) {
    const owners = new Set(raw.owner.map((value) => value.toLowerCase()));
    if (raw.repository.some((value) => !owners.has(value.slice(0, value.indexOf("/")).toLowerCase()))) return false;
  }
  if (raw.type?.some((value) => !SUPPORTED_TYPE_GROUPS.has(value))) return false;
  return true;
}

function searchFromFilters(filters: EffectiveFilters): ActivitySearch {
  const result: ActivitySearch = {};
  if (filters.owners !== null) result.owner = [...filters.owners];
  if (filters.repositories !== null) result.repository = [...filters.repositories];
  if (filters.types !== null) result.type = [...filters.types];
  result.time = filters.time;
  return result;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameActivitySearch(a: ActivitySearch, b: ActivitySearch): boolean {
  return (
    sameStringArray(a.owner, b.owner) &&
    sameStringArray(a.repository, b.repository) &&
    sameStringArray(a.type, b.type) &&
    a.time === b.time
  );
}

function readStoredActivitySearch(): ActivitySearch | null {
  try {
    const raw = localStorage.getItem(ACTIVITY_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const validated = validateActivitySearch(parsed as Record<string, unknown>);
    return Object.keys(validated).length === 0 ? null : validated;
  } catch {
    return null;
  }
}

function withActivitySearch(previous: Record<string, unknown>, next: ActivitySearch): Record<string, unknown> {
  const result: Record<string, unknown> = { ...previous };
  for (const key of [
    ...ACTIVITY_FILTER_KEYS,
    ...ACTIVITY_FILTER_ALIASES.owner,
    ...ACTIVITY_FILTER_ALIASES.repository,
    ...ACTIVITY_FILTER_ALIASES.type,
    ...ACTIVITY_FILTER_ALIASES.time,
  ]) {
    delete result[key];
  }
  return { ...result, ...next };
}

function rowSearchText(row: ActivityRow): string {
  return `${row.actor ?? ""} ${row.verb} ${row.object} ${row.kind} ${row.repository ?? ""} ${row.refs.map((r) => r.ref).join(" ")}`.toLowerCase();
}

function ownerOf(repository: string): string {
  const slash = repository.indexOf("/");
  return slash <= 0 ? "" : repository.slice(0, slash);
}

function failureDescription(state: ScopedActivitySourceState): string {
  const source = SOURCE_LABEL[state.source];
  if (state.error !== null) return `${source} source unavailable — ${state.scope.repository}: ${state.error}`;
  if (state.olderError !== null) return `${source} older activity unavailable — ${state.scope.repository}: ${state.olderError}`;
  return "";
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const GLOBAL_WIDE_MIN_WIDTH = 820;

interface FeedBufferState {
  feedKey: string;
  knownIds: ReadonlySet<string>;
  maxAt: number | null;
  bufferedIds: ReadonlySet<string>;
}

type ActivityFeedItem =
  | { type: "day"; key: string; label: string; zone: string; title: string }
  | { type: "row"; key: string; row: ActivityRow }
  | { type: "older"; key: string; state: ScopedActivitySourceState };

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function maxActivityAt(rows: readonly ActivityRow[]): number | null {
  let max: number | null = null;
  for (const row of rows) if (max === null || row.at > max) max = row.at;
  return max;
}

function buildFeedItems(
  rows: readonly ActivityRow[],
  olderSources: readonly ScopedActivitySourceState[],
  now: number,
  withDaySeparators: boolean,
): ActivityFeedItem[] {
  const items: ActivityFeedItem[] = [];
  let lastDay: string | null = null;
  for (const row of rows) {
    const dayKey = localDayKey(row.at);
    if (withDaySeparators && dayKey !== lastDay) {
      lastDay = dayKey;
      const separator = daySeparator(row.at, now);
      items.push({ type: "day", key: `day:${dayKey}`, label: separator.label, zone: separator.zone, title: separator.title });
    }
    items.push({ type: "row", key: `row:${row.id}`, row });
  }
  for (const state of olderSources) {
    items.push({ type: "older", key: `older:${state.source}:${state.scope.repository}`, state });
  }
  return items;
}

export function ActivitySurface({ scope }: { scope: ActivitySurfaceScope }) {
  const { inspect, layout, repo: shellRepo } = useShell();
  const navigate = useNavigate();
  const router = useRouter();
  const repos = useRepos();
  const projects = useProjects();
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const routeSearch = validateActivitySearch(rawSearch);
  const routeHasKeys = ACTIVITY_FILTER_KEYS.some((key) => Object.prototype.hasOwnProperty.call(routeSearch, key));
  const routeActivityKey = JSON.stringify(routeSearch);
  const storedSearchRef = useRef<ActivitySearch | null | undefined>(undefined);
  if (storedSearchRef.current === undefined) storedSearchRef.current = readStoredActivitySearch();

  const reposReady = scope.kind === "repository" || repos.data !== undefined;
  const projectsReady = projects.data !== undefined || projects.isError;
  const ready = reposReady && projectsReady;
  const accessibleRepos = scope.kind === "global" ? (repos.data ?? []) : [];
  const sourceSearch = routeHasKeys ? routeSearch : storedSearchRef.current ?? null;
  // The search this mount started from, captured before the normalization
  // effect rewrites a degraded URL into canonical form. Losslessness is
  // judged against this capture (evaluated once repositories load), because
  // the rewritten canonical form would always pass a per-render check. The
  // first user commit clears it so later changes after a degraded mount persist.
  const initialSearchRef = useRef<ActivitySearch | null | undefined>(undefined);
  if (initialSearchRef.current === undefined) initialSearchRef.current = sourceSearch;
  const filters = ready && scope.kind === "global" ? normalizeFilters(sourceSearch, accessibleRepos) : DEFAULT_FILTERS;
  const canonicalSearch = ready && scope.kind === "global" ? searchFromFilters(filters) : null;
  const canonicalKey = canonicalSearch === null ? "" : JSON.stringify(canonicalSearch);
  const persistableFilters =
    ready &&
    scope.kind === "global" &&
    activitySearchIsLossless(sourceSearch, accessibleRepos) &&
    activitySearchIsLossless(initialSearchRef.current ?? null, accessibleRepos);

  const selectedOwnersLower = filters.owners === null ? null : new Set(filters.owners.map((owner) => owner.toLowerCase()));
  const selectedReposLower = filters.repositories === null ? null : new Set(filters.repositories.map((repository) => repository.toLowerCase()));
  const inScopeRepos = ready
    ? accessibleRepos.filter(
        (repo) =>
          (selectedOwnersLower === null || selectedOwnersLower.has(repo.owner.toLowerCase())) &&
          (selectedReposLower === null || selectedReposLower.has(repo.fullName.toLowerCase())),
      )
    : [];
  const sortedInScopeRepos = [...inScopeRepos].sort((a, b) => compareStrings(a.fullName, b.fullName));
  const shellRepoLower = shellRepo.fullName.toLowerCase();
  const shellInScope = sortedInScopeRepos.find((repo) => repo.fullName.toLowerCase() === shellRepoLower);
  const orderedInScopeRepos =
    shellInScope === undefined
      ? sortedInScopeRepos
      : [shellInScope, ...sortedInScopeRepos.filter((repo) => repo !== shellInScope)];
  const loadedGlobalRepos = orderedInScopeRepos.slice(0, MAX_GLOBAL_ACTIVITY_SCOPES);
  const attribution = buildProjectAttribution(
    projects.data,
    repos.data ?? [],
    shellRepo.fullName,
    scope.kind === "repository" ? scope.repository : null,
  );
  const projectIdForRepository = (repository: string): string | null =>
    attribution.projectByRepository.get(repository.toLowerCase()) ?? null;
  const truncatedRepositoryCount = sortedInScopeRepos.length - loadedGlobalRepos.length;
  const scopes = !ready
    ? []
    : scope.kind === "repository"
      ? [{ repository: scope.repository, projectId: projectIdForRepository(scope.repository) }]
      : loadedGlobalRepos.map((repo) => ({
          repository: repo.fullName,
          projectId: projectIdForRepository(repo.fullName),
        }));
  const { states, loadOlder, refetch } = useActivityFeed({ scopes: ready ? scopes : [] });
  const visibleStates = states.filter((state) => !(state.source === "substrate" && state.scope.projectId === null));
  const substrateAvailable = visibleStates.some((state) => state.source === "substrate");

  const [active, setActive] = useState<ActivitySource | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [removedNotice, setRemovedNotice] = useState(0);
  const [warningOpen, setWarningOpen] = useState(false);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [feedWidth, setFeedWidth] = useState<number | null>(null);
  const [scrollToTopSignal, setScrollToTopSignal] = useState(0);
  const [bufferState, setBufferState] = useState<FeedBufferState>(() => ({
    feedKey: "",
    knownIds: EMPTY_ID_SET,
    maxAt: null,
    bufferedIds: EMPTY_ID_SET,
  }));
  const atTopRef = useRef(true);
  const lastInspectedRowIdRef = useRef<string | null>(null);
  const inspectorOpen = layout.inspector.state !== "CLOSED";
  const wasInspectorOpenRef = useRef(inspectorOpen);
  const fetchingActivity = useIsFetching({ queryKey: ["activity"] });
  const hadPendingRef = useRef(false);
  const sawRefreshFetchingRef = useRef(false);
  const persistedKeyRef = useRef<string | null>(null);
  const noticeKeyRef = useRef<string | null>(null);
  const noticeArmedRef = useRef(false);
  const anyPending = states.some((state) => state.pending);
  const anySuccess = states.some((state) => state.error === null && !state.pending);
  const anySuccessRef = useRef(anySuccess);
  anySuccessRef.current = anySuccess;

  useEffect(() => {
    if (anyPending) {
      hadPendingRef.current = true;
      return;
    }
    if ((hadPendingRef.current || lastSuccessAt === null) && anySuccess) {
      hadPendingRef.current = false;
      setLastSuccessAt(Date.now());
    }
  }, [anyPending, anySuccess, lastSuccessAt]);

  useEffect(() => {
    if (!refreshing) {
      sawRefreshFetchingRef.current = false;
      return;
    }
    if (fetchingActivity > 0) {
      sawRefreshFetchingRef.current = true;
      return;
    }
    if (sawRefreshFetchingRef.current) {
      sawRefreshFetchingRef.current = false;
      setRefreshing(false);
      if (anySuccessRef.current) setLastSuccessAt(Date.now());
      return;
    }
    // A fast fixture can resolve in the same batch that starts the refresh, so no render
    // observes `fetchingActivity > 0`. Let that batch settle before closing the refresh.
    const timer = window.setTimeout(() => {
      sawRefreshFetchingRef.current = false;
      setRefreshing(false);
      if (anySuccessRef.current) setLastSuccessAt(Date.now());
    }, 0);
    return () => window.clearTimeout(timer);
  }, [refreshing, fetchingActivity]);

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    refetch();
  };

  useEffect(() => {
    if (removedNotice === 0 || noticeKeyRef.current === null) return;
    if (!noticeArmedRef.current) {
      if (canonicalKey === noticeKeyRef.current) noticeArmedRef.current = true;
      return;
    }
    if (canonicalKey !== noticeKeyRef.current) {
      noticeArmedRef.current = false;
      noticeKeyRef.current = null;
      setRemovedNotice(0);
    }
  }, [canonicalKey, removedNotice]);

  useEffect(() => {
    if (!ready || scope.kind !== "global" || canonicalKey === "" || !persistableFilters) return;
    if (persistedKeyRef.current === canonicalKey) return;
    persistedKeyRef.current = canonicalKey;
    try {
      localStorage.setItem(ACTIVITY_STORAGE_KEY, canonicalKey);
    } catch {
      // Storage can be unavailable (private mode/quota); filters still live in the URL.
    }
  }, [ready, scope.kind, canonicalKey, persistableFilters]);

  useEffect(() => {
    if (!ready || scope.kind !== "global" || canonicalSearch === null) return;
    if (sameActivitySearch(routeSearch, canonicalSearch)) return;
    // Defer one macrotask so a navigation leaving /activity (for example a sidebar click
    // before the repository registry resolves) cannot be overwritten by URL normalization.
    const timer = window.setTimeout(() => {
      if (router.state.location.pathname !== "/activity") return;
      void navigate({
        to: "/activity",
        replace: true,
        search: (previous: Record<string, unknown>) => withActivitySearch(previous, canonicalSearch),
      } as never);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [ready, scope.kind, canonicalKey, routeActivityKey, navigate, router]);

  const queryFilters: ActivityFilters =
    scope.kind === "global"
      ? { owner: filters.owners, repository: filters.repositories, type: filters.types, time: filters.time }
      : {};
  const counts = activityCounts(visibleStates, queryFilters);
  const sourceCount = (source: ActivitySource): number | null => (source === "substrate" && !substrateAvailable ? null : counts.bySource[source]);
  const total = (count: number | null): number | string => count ?? "—";
  const tabs = [
    { id: "all", label: "All", count: total(counts.all) },
    { id: "github", label: SOURCE_LABEL.github, count: total(sourceCount("github")) },
    { id: "substrate", label: SOURCE_LABEL.substrate, count: total(sourceCount("substrate")) },
  ];

  const mergedAll = mergeActivity(visibleStates.map((state) => state.rows));
  const filtered = filterActivity(mergedAll, queryFilters);
  const sourceRows = active === null ? filtered : filtered.filter((row) => row.source === active);
  const normalizedQuery = query.trim().toLowerCase();
  const rows = normalizedQuery === "" ? sourceRows : sourceRows.filter((row) => rowSearchText(row).includes(normalizedQuery));
  const globalDensity: "wide" | "narrow" = (feedWidth ?? 960) < GLOBAL_WIDE_MIN_WIDTH ? "narrow" : "wide";
  const olderSources = visibleStates.filter((state) => state.cursor !== null && (active === null || state.source === active));
  const feedKey = JSON.stringify(
    scope.kind === "global"
      ? ["global", active, normalizedQuery, canonicalKey]
      : ["repository", scope.repository, active, normalizedQuery],
  );
  const liveIds = new Set(rows.map((row) => row.id));
  const tracked = bufferState.feedKey === feedKey ? bufferState : null;
  const addedRows =
    tracked === null
      ? []
      : rows.filter((row) => !tracked.knownIds.has(row.id) && (tracked.maxAt === null || row.at >= tracked.maxAt));
  let effectiveBuffered: ReadonlySet<string>;
  if (tracked === null) {
    effectiveBuffered = EMPTY_ID_SET;
  } else {
    const kept = new Set<string>();
    for (const id of tracked.bufferedIds) if (liveIds.has(id)) kept.add(id);
    if (addedRows.length > 0 && !atTopRef.current) {
      for (const row of addedRows) kept.add(row.id);
      effectiveBuffered = kept;
    } else if (addedRows.length > 0) {
      effectiveBuffered = EMPTY_ID_SET;
    } else {
      effectiveBuffered = kept.size === tracked.bufferedIds.size ? tracked.bufferedIds : kept;
    }
  }
  const liveMaxAt = maxActivityAt(rows);
  const nextMaxAt = tracked === null || tracked.maxAt === null ? liveMaxAt : liveMaxAt === null ? tracked.maxAt : Math.max(tracked.maxAt, liveMaxAt);
  useEffect(() => {
    if (
      bufferState.feedKey === feedKey &&
      bufferState.maxAt === nextMaxAt &&
      sameIdSet(bufferState.knownIds, liveIds) &&
      sameIdSet(bufferState.bufferedIds, effectiveBuffered)
    ) {
      return;
    }
    setBufferState({ feedKey, knownIds: liveIds, maxAt: nextMaxAt, bufferedIds: effectiveBuffered });
  });
  const visibleRows = effectiveBuffered.size === 0 ? rows : rows.filter((row) => !effectiveBuffered.has(row.id));
  const bufferedCount = effectiveBuffered.size;
  const feedItems = buildFeedItems(visibleRows, olderSources, Date.now(), scope.kind === "global");

  const failures = visibleStates.filter((state) => state.error !== null || state.olderError !== null);
  const failureSources = new Set(failures.filter((state) => state.error !== null).map((state) => state.source));
  const onlyOlderFailures = failures.length > 0 && failures.every((state) => state.error === null && state.olderError !== null);
  const warningSummary =
    failures.length === 0
      ? null
      : onlyOlderFailures
        ? "Some older activity could not be loaded"
        : failureSources.size === 1
          ? `${SOURCE_LABEL[[...failureSources][0]!]} source unavailable`
          : `${failures.length} activity reads could not be loaded`;
  const loading = !ready || (visibleStates.length > 0 && visibleStates.every((state) => state.pending));
  const allDown = ready && visibleStates.length > 0 && visibleStates.every((state) => state.error !== null);

  const ownerOptions: ScopeOption[] = [...new Set(accessibleRepos.map((repo) => repo.owner))].sort(compareStrings).map((owner) => ({ value: owner, label: owner }));
  const allowedRepoOptions = accessibleRepos.filter(
    (repo) => filters.owners === null || filters.owners.some((owner) => owner.toLowerCase() === repo.owner.toLowerCase()),
  );
  const repoOptions: ScopeOption[] = [...allowedRepoOptions]
    .sort((a, b) => compareStrings(a.fullName, b.fullName))
    .map((repo) => ({ value: repo.fullName, label: repo.fullName }));
  const repoGroups: ScopeOptionGroup[] = (() => {
    const groups = new Map<string, ScopeOption[]>();
    for (const option of repoOptions) {
      const owner = ownerOf(option.value);
      const group = groups.get(owner) ?? [];
      group.push(option);
      groups.set(owner, group);
    }
    return [...groups.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([label, options]) => ({ label, options }));
  })();
  const typeOptions: ScopeOption[] = ACTIVITY_TYPE_GROUPS.map((group) => ({ value: group.value, label: group.label }));

  const commitGlobalFilters = (next: EffectiveFilters, removed = 0) => {
    if (scope.kind !== "global") return;
    const canonical = searchFromFilters(next);
    const nextKey = JSON.stringify(canonical);
    setRemovedNotice(removed);
    noticeKeyRef.current = removed > 0 ? nextKey : null;
    noticeArmedRef.current = false;
    // A no-op commit (re-selecting the already-selected value) must not clear
    // the mount-time capture: on a degraded mount that would let the degraded
    // canonical form overwrite the last valid stored filters.
    if (sameActivitySearch(canonical, canonicalSearch ?? {})) return;
    initialSearchRef.current = null;
    void navigate({
      to: "/activity",
      search: (previous: Record<string, unknown>) => withActivitySearch(previous, canonical),
    } as never);
  };

  const changeOwners = (nextOwners: string[] | null) => {
    if (scope.kind !== "global") return;
    const next: EffectiveFilters = { ...filters, owners: nextOwners };
    let removed = 0;
    if (nextOwners !== null && filters.repositories !== null) {
      const allowedOwners = new Set(nextOwners.map((owner) => owner.toLowerCase()));
      const kept = filters.repositories.filter((repository) => allowedOwners.has(ownerOf(repository).toLowerCase()));
      removed = filters.repositories.length - kept.length;
      next.repositories = kept;
    }
    commitGlobalFilters(next, removed);
  };

  const resetFilters = () => {
    setQuery("");
    setOpenId(null);
    if (scope.kind === "global") commitGlobalFilters({ ...DEFAULT_FILTERS }, 0);
  };

  /** The row opens where its first openable reference lives — the same gesture as every other list. */
  const inspectRow = (row: ActivityRow) => {
    const ref = row.refs.find((r) => OPENABLE.has(r.kind));
    if (ref === undefined) return;
    lastInspectedRowIdRef.current = row.id;
    inspect({ kind: ref.kind as "issue" | "pr" | "gh-issue" | "commit", ref: ref.ref });
  };

  const inspectReference = (row: ActivityRow, reference: DrawerableReference) => {
    lastInspectedRowIdRef.current = row.id;
    inspect(reference);
  };

  const showNewEvents = () => {
    setBufferState((previous) => ({ ...previous, bufferedIds: EMPTY_ID_SET }));
    setScrollToTopSignal((value) => value + 1);
  };

  useEffect(() => {
    if (wasInspectorOpenRef.current && !inspectorOpen) {
      const id = lastInspectedRowIdRef.current;
      if (id !== null) {
        const wrapper = Array.from(document.querySelectorAll<HTMLElement>("[data-activity-row-id]")).find(
          (element) => element.getAttribute("data-activity-row-id") === id,
        );
        wrapper?.querySelector<HTMLElement>('[data-testid="activity-row"]')?.focus();
      }
    }
    wasInspectorOpenRef.current = inspectorOpen;
  }, [inspectorOpen]);

  /** The same reference, opened on GitHub: the row's second action, when the reference has a URL. */
  const externalHref = (row: ActivityRow): string | null => {
    const ref = row.refs.find((r) => r.kind === "pr" || r.kind === "gh-issue");
    if (ref === undefined) return null;
    const hash = ref.ref.lastIndexOf("#");
    const number = Number(ref.ref.slice(hash + 1));
    const fullName = row.repository ?? ref.ref.slice(0, hash);
    if (!Number.isFinite(number) || !fullName.includes("/")) return null;
    return ref.kind === "pr" ? pullUrl(fullName, number) : githubIssueUrl(fullName, number);
  };

  /** Double click leaves the app, exactly as it does on the PR and GitHub-issue lists. */
  const openRow = (row: ActivityRow) => {
    const ref = row.refs.find((r) => r.kind === "pr" || r.kind === "gh-issue" || r.kind === "issue");
    if (ref === undefined) return;
    if (ref.kind === "issue") {
      if (row.repository === null) return;
      const slash = row.repository.indexOf("/");
      if (slash <= 0) return;
      const owner = row.repository.slice(0, slash);
      const name = row.repository.slice(slash + 1);
      void navigate({ to: `/rep/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/work/issues/${encodeURIComponent(ref.ref)}` } as never);
      return;
    }
    const hash = ref.ref.lastIndexOf("#");
    const number = Number(ref.ref.slice(hash + 1));
    if (!Number.isFinite(number)) return;
    const fullName = row.repository ?? ref.ref.slice(0, hash);
    if (!fullName.includes("/")) return;
    const href = ref.kind === "pr" ? pullUrl(fullName, number) : githubIssueUrl(fullName, number);
    window.open(href, "_blank", "noreferrer");
  };

  const fixedRepoName = scope.kind === "repository" ? scope.repository : null;
  const scopeNotice =
    scope.kind === "global" && ready && accessibleRepos.length > MAX_GLOBAL_ACTIVITY_SCOPES
      ? truncatedRepositoryCount > 0
        ? `Showing ${loadedGlobalRepos.length} of ${sortedInScopeRepos.length} matching repositories — global activity loads at most ${MAX_GLOBAL_ACTIVITY_SCOPES} repository scopes at a time. Narrow filters to load others.`
        : `${accessibleRepos.length} tracked repositories — global activity loads at most ${MAX_GLOBAL_ACTIVITY_SCOPES} repository scopes at a time; current filters load ${sortedInScopeRepos.length}.`
      : null;
  const shownRepositories = scope.kind === "global" ? loadedGlobalRepos.map((repo) => repo.fullName) : [scope.repository];
  const excludedRepositories = ready ? excludedRepositoryAttributions(attribution, shownRepositories) : [];
  const ambiguousNotice =
    excludedRepositories.length > 0
      ? `Substrate activity is not shown for ${excludedRepositories
          .map(({ repository, attributedRepository }) => `${repository} (attributed to ${attributedRepository})`)
          .join(", ")}: duplicate repository names or shared git roots map to the same Substrate project, so only one repository may claim its rows without misattributing them. GitHub activity is unaffected.`
      : null;
  const noActivityTitle =
    !ready
      ? "Loading activity"
      : scope.kind === "repository" && fixedRepoName !== null
        ? active === null
          ? `No activity matches these filters for ${fixedRepoName}`
          : `No ${SOURCE_LABEL[active].toLowerCase()} activity matches these filters for ${fixedRepoName}`
        : active === null
          ? "No activity matches these filters"
          : `No ${SOURCE_LABEL[active].toLowerCase()} activity matches these filters`;

  const coverage = (["github", "substrate"] as const).map((source) => {
    const label = SOURCE_LABEL[source];
    const sourceStates = visibleStates.filter((state) => state.source === source);
    if (source === "substrate" && !substrateAvailable) {
      return `${label}: unavailable — no mapped project in scope; older-history coverage unknown`;
    }
    if (sourceStates.length === 0) return `${label}: not in scope — no older-history coverage`;
    if (sourceStates.some((state) => state.pending)) return `${label}: loading coverage…`;
    if (sourceStates.every((state) => state.error !== null)) return `${label}: unavailable — older-history coverage unknown`;
    if (sourceStates.some((state) => state.cursor !== null)) return `${label}: older history is available beyond the loaded page`;
    return `${label}: loaded page only — older history may exist and is not included`;
  });

  const refreshLabel = lastSuccessAt === null ? "Not refreshed yet" : `Updated ${relativeTime(lastSuccessAt)}`;

  return (
    <section aria-label="Activity" data-activity-density={scope.kind === "global" ? globalDensity : undefined} className="flex min-h-0 flex-1 flex-col">
      <div className="sticky top-0 z-10 shrink-0 bg-surface" data-testid="activity-toolbar">
        <SurfaceToolbar>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-1">
            <h1 className="shrink-0 whitespace-nowrap text-sm font-medium text-ink">{scope.kind === "global" ? "Global activity" : "Activity"}</h1>
            {scope.kind === "repository" && (
              <>
                <span className="truncate font-mono text-xs text-ink-muted" data-testid="activity-repo-name" title={scope.repository}>
                  {scope.repository}
                </span>
                <a
                  href="/activity"
                  data-testid="activity-global-link"
                  onClick={(event) => {
                    event.preventDefault();
                    void navigate({ to: "/activity" } as never);
                  }}
                  className="shrink-0 text-xs text-accent-ink underline-offset-2 outline-none hover:underline focus-visible:underline"
                >
                  Global activity
                </a>
              </>
            )}
          </div>
          <span
            className="shrink-0 px-1 text-xs text-ink-faint"
            data-testid="activity-refresh-time"
            title={lastSuccessAt === null ? undefined : new Date(lastSuccessAt).toISOString()}
          >
            {refreshLabel}
          </span>
          <ToolbarButton icon="live" onClick={refresh} disabled={refreshing}>
            Refresh
          </ToolbarButton>
        </SurfaceToolbar>
        <SurfaceToolbar>
          {scope.kind === "global" && (
            <>
              <MultiSelectControl
                label="Organizations"
                selected={filters.owners}
                options={ownerOptions}
                onChange={changeOwners}
                testId="activity-owners-filter"
              />
              <MultiSelectControl
                label="Repositories"
                selected={filters.repositories}
                options={repoOptions}
                groups={repoGroups}
                onChange={(next) => commitGlobalFilters({ ...filters, repositories: next })}
                testId="activity-repositories-filter"
              />
              <MultiSelectControl
                label="Event types"
                selected={filters.types}
                options={typeOptions}
                onChange={(next) => commitGlobalFilters({ ...filters, types: next as ActivityTypeGroup[] | null })}
                testId="activity-types-filter"
              />
              <TimePresetControl value={filters.time} onChange={(next) => commitGlobalFilters({ ...filters, time: next })} />
            </>
          )}
          <div
            className="flex min-w-0 items-center"
            title="Counts are loaded events matching the current filters other than source; — means unavailable"
          >
            <ToolbarTabs
              label="Activity source"
              tabs={tabs}
              value={active ?? "all"}
              onChange={(id) => setActive(id === "all" ? null : (id as ActivitySource))}
            />
            <span className="sr-only">Counts show loaded events matching current filters other than source. A dash means unavailable.</span>
          </div>
          <ListFilter value={query} onChange={setQuery} count={rows.length} total={sourceRows.length} placeholder="Filter loaded events" />
        </SurfaceToolbar>
      </div>
      {scopeNotice !== null && (
        <div role="status" data-testid="activity-scope-notice" className="flex shrink-0 items-center gap-2 border-b border-border-muted px-3 py-1.5 text-xs text-ink-muted">
          <Icon name="alert" size="xs" className="shrink-0 text-ink-faint" />
          <span>{scopeNotice}</span>
        </div>
      )}
      {ambiguousNotice !== null && (
        <div role="status" data-testid="activity-ambiguous-notice" className="flex shrink-0 items-center gap-2 border-b border-border-muted px-3 py-1.5 text-xs text-ink-muted">
          <Icon name="alert" size="xs" className="shrink-0 text-ink-faint" />
          <span>{ambiguousNotice}</span>
        </div>
      )}
      {removedNotice > 0 && (
        <div role="status" data-testid="activity-filter-notice" className="flex shrink-0 items-center gap-2 border-b border-border-muted px-3 py-1.5 text-xs text-ink-muted">
          <Icon name="alert" size="xs" className="shrink-0 text-danger" />
          <span>
            {removedNotice} repository selection{removedNotice === 1 ? "" : "s"} removed by organization filter
          </span>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        {!allDown && warningSummary !== null && (
          <div data-testid="activity-partial-warning" role="status" className="flex min-h-8 shrink-0 flex-wrap items-center gap-2 border-b border-border-muted px-3 py-1 text-xs text-ink-muted">
            <Icon name="alert" size="xs" className="shrink-0 text-danger" />
            <span className="min-w-0 flex-1">{warningSummary}</span>
            <button
              type="button"
              aria-expanded={warningOpen}
              onClick={() => setWarningOpen((open) => !open)}
              className="rounded-sm px-1 text-xs text-ink-muted outline-none hover:bg-hover hover:text-ink focus-visible:bg-hover"
            >
              {warningOpen ? "Hide details" : "Details"}
            </button>
            <button
              type="button"
              onClick={refresh}
              className="rounded-sm px-1 text-xs font-medium text-accent-ink outline-none hover:bg-hover focus-visible:bg-hover"
            >
              Retry
            </button>
            {warningOpen && (
              <ul className="basis-full list-disc pl-5 text-ink-faint" data-testid="activity-partial-details">
                {failures.map((state) => (
                  <li key={`${state.source}:${state.scope.repository}:${state.error !== null ? "error" : "older"}`} className="break-words">
                    {failureDescription(state)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {bufferedCount > 0 && (
          <div className="flex shrink-0 justify-center border-b border-border-muted bg-surface px-3 py-1.5" data-testid="activity-new-events">
            <button
              type="button"
              onClick={showNewEvents}
              className="rounded-full border border-border-muted bg-raised px-2.5 py-1 text-xs font-medium text-accent-ink outline-none hover:bg-hover focus-visible:bg-hover"
            >
              {bufferedCount} new event{bufferedCount === 1 ? "" : "s"} - Show
            </button>
          </div>
        )}
        {scope.kind === "global" && repos.isError ? (
          <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
            <ErrorState title="Tracked repositories unavailable" error={repos.error} />
          </div>
        ) : allDown ? (
          <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
            <ErrorState title="Activity sources unavailable" error={failures.map(failureDescription).join("\n")} />
          </div>
        ) : loading ? (
          <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
            <LoadingState label="Loading activity" />
          </div>
        ) : !ready ? (
          <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
            <LoadingState label="Loading activity" />
          </div>
        ) : rows.length === 0 ? (
          <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
            {accessibleRepos.length === 0 && scope.kind === "global" && filters.owners === null && filters.repositories === null ? (
              <EmptyState icon="activity" title="No tracked repositories">
                Add or track a repository to see activity across repositories.
              </EmptyState>
            ) : (
              <EmptyState icon="activity" title={noActivityTitle}>
                <button
                  type="button"
                  onClick={resetFilters}
                  className="rounded-md border border-border-muted px-2 py-1 text-xs text-ink-muted outline-none hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40"
                >
                  Reset filters
                </button>
              </EmptyState>
            )}
          </div>
        ) : (
          <VirtualList
            items={feedItems}
            rowHeight={(item) => (item.type === "day" ? 28 : item.type === "row" && scope.kind === "global" && globalDensity === "narrow" ? 48 : 32)}
            getKey={(item) => item.key}
            label="Activity feed"
            flush
            listElement="ol"
            measureRows={(item) => item.type === "row" && openId === item.row.id}
            preserveAnchor
            layoutKey={scope.kind === "global" ? `global:${globalDensity}:${openId ?? ""}` : `repository:${openId ?? ""}`}
            scrollToTopSignal={scrollToTopSignal}
            onWidth={(width) => setFeedWidth(width)}
            onAtTopChange={(atTop) => {
              atTopRef.current = atTop;
              if (atTop) {
                setBufferState((previous) =>
                  previous.bufferedIds.size === 0 ? previous : { ...previous, bufferedIds: EMPTY_ID_SET },
                );
              }
            }}
            getItemRole={(item) => (item.type === "day" ? "presentation" : "listitem")}
            getItemClassName={(item) => (item.type === "row" || item.type === "older" ? "flex flex-col" : undefined)}
            getItemAttributes={(item) =>
              item.type === "row"
                ? {
                    "data-source": item.row.source,
                    "data-kind": item.row.kind,
                    "data-repository": item.row.repository ?? "",
                    "data-project": item.row.projectId ?? "",
                    "data-activity-row-id": item.row.id,
                  }
                : item.type === "older"
                  ? { "data-testid": "activity-older-item" }
                  : {}
            }
            renderRow={(item) => {
              if (item.type === "day") {
                return (
                  <div
                    role="separator"
                    aria-label={`${item.label}${item.zone === "" ? "" : ` ${item.zone}`}`}
                    data-testid="activity-day-separator"
                    title={item.title}
                    className="flex h-7 items-center gap-1.5 px-3 text-2xs font-medium uppercase tracking-wide text-ink-faint"
                  >
                    <span>{item.label}</span>
                    {item.zone !== "" && <span className="font-normal normal-case tracking-normal">{item.zone}</span>}
                  </div>
                );
              }
              if (item.type === "older") {
                const state = item.state;
                return (
                  <ListRow
                    testId="activity-older"
                    className="h-row"
                    leading={<Icon name="back" size="xs" className="shrink-0 text-ink-faint" />}
                    title={
                      <span className="text-xs text-ink-muted">
                        {`Load older ${SOURCE_LABEL[state.source].toLowerCase()} activity${scope.kind === "global" ? ` for ${state.scope.repository}` : ""}`}
                      </span>
                    }
                    onActivate={() => void loadOlder(state.scope, state.source as Exclude<ActivitySource, "jira">)}
                  />
                );
              }
              const row = item.row;
              const open = openId === row.id;
              const canInspect = row.refs.some((r) => OPENABLE.has(r.kind));
              return (
                <ReferenceActionsProvider repo={row.repository ?? undefined} open={(reference) => inspectReference(row, reference)}>
                  {scope.kind === "global" ? (
                    <GlobalFeedRow
                      row={row}
                      open={open}
                      density={globalDensity}
                      onToggle={() => setOpenId(openId === row.id ? null : row.id)}
                      onInspect={canInspect ? () => inspectRow(row) : undefined}
                      onOpen={canInspect ? () => openRow(row) : undefined}
                      href={externalHref(row)}
                    />
                  ) : (
                    <FeedRow
                      row={row}
                      open={open}
                      onToggle={() => setOpenId(openId === row.id ? null : row.id)}
                      onInspect={canInspect ? () => inspectRow(row) : undefined}
                      onOpen={canInspect ? () => openRow(row) : undefined}
                      href={externalHref(row)}
                    />
                  )}
                </ReferenceActionsProvider>
              );
            }}
          />
        )}
      </div>
      <footer
        data-testid="activity-coverage"
        aria-label="Activity coverage"
        className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border-muted px-3 py-2 text-2xs text-ink-faint"
      >
        {scope.kind === "global" && <span>{`Window: ${ACTIVITY_TIME_LABEL[filters.time]} — loaded events only`}</span>}
        {coverage.map((line) => (
          <span key={line}>{line}</span>
        ))}
      </footer>
    </section>
  );
}
