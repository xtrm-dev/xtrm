import { useEffect, useRef, useState } from "react";
import { useIsFetching } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { projectForRepo, useActivityFeed, useProjects, useRepos } from "../app/queries.ts";
import { JournalBody } from "../issues/IssueJournal.tsx";
import { ReferenceActionsProvider, ReferenceChip, type ContextReference } from "../refs/references.tsx";
import { useShell } from "../shell/context.tsx";
import { Badge, type BadgeTone } from "../ui/badge.tsx";
import { Icon, type IconName } from "../ui/icon.tsx";
import { RowAction } from "../ui/row-action.tsx";
import { ListRow } from "../ui/list-row.tsx";
import { EmptyState, ErrorState, LoadingState, SurfaceToolbar, cx, relativeTime } from "../ui/primitives.tsx";
import { ListFilter, ToolbarButton, ToolbarTabs } from "../ui/toolbar.tsx";
import { activityCounts, filterActivity, mergeActivity, type ActivityFilters, type ActivityTimePreset, type ActivityTypeGroup } from "../activity/merge.ts";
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
  const link = row.refs.find((r) => r.kind === "pr" || r.kind === "gh-issue");
  const issue = row.refs.find((r) => r.kind === "issue");
  // GitHub events point at the pull request or tracker issue; a Substrate event points at the work
  // issue it was recorded on, whose chip already carries the key and the title.
  const target: ContextReference | null =
    github && link !== undefined
      ? { kind: link.kind === "pr" ? "pr" : "gh-issue", ref: link.ref }
      : !github && issue !== undefined
        ? { kind: "issue", ref: issue.ref }
        : null;
  const expandable = row.body !== null;
  return (
    <li data-source={row.source} data-kind={row.kind} data-repository={row.repository ?? ""} data-project={row.projectId ?? ""} className="flex flex-col">
      <ListRow
        testId="activity-row"
        className="h-row"
        onActivate={onInspect}
        onDoubleClick={onOpen}
        leading={
          <>
            {expandable ? (
              <button
                type="button"
                aria-expanded={open}
                aria-label={open ? "Hide the entry body" : "Show the entry body"}
                data-testid="activity-expand"
                onClick={(e) => {
                  // The row inspects; the chevron only opens the body.
                  e.stopPropagation();
                  onToggle();
                }}
                className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-ink-faint outline-none hover:text-ink focus-visible:bg-hover focus-visible:text-ink"
              >
                <Icon name={open ? "chevronDown" : "chevronRight"} size="micro" />
              </button>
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
        actions={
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
        }
      />
      {open && row.body !== null && (
        <div data-testid="activity-body" className="pb-3 pl-5 pr-3">
          <JournalBody text={row.body} />
        </div>
      )}
    </li>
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

export function ActivitySurface({ scope }: { scope: ActivitySurfaceScope }) {
  const { inspect } = useShell();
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
  const loadedGlobalRepos = sortedInScopeRepos.slice(0, MAX_GLOBAL_ACTIVITY_SCOPES);
  // Substrate projects bind to repositories by name only (projectForRepo), so
  // two tracked repositories sharing a name (alpha/app + beta/app) would both
  // claim the same project and misattribute its rows. Those scopes load no
  // Substrate state (projectId null => excluded as unmapped); GitHub is unaffected.
  const repoNameCounts = new Map<string, number>();
  for (const tracked of repos.data ?? []) {
    const key = tracked.name.toLowerCase();
    repoNameCounts.set(key, (repoNameCounts.get(key) ?? 0) + 1);
  }
  const hasAmbiguousRepoName = (name: string): boolean => (repoNameCounts.get(name.toLowerCase()) ?? 0) > 1;
  const truncatedRepositoryCount = sortedInScopeRepos.length - loadedGlobalRepos.length;
  const scopes = !ready
    ? []
    : scope.kind === "repository"
      ? [
          {
            repository: scope.repository,
            projectId:
              projects.data === undefined ||
              hasAmbiguousRepoName(scope.repository.slice(scope.repository.indexOf("/") + 1))
                ? null
                : (projectForRepo(projects.data, { name: scope.repository.slice(scope.repository.indexOf("/") + 1) })?.id ?? null),
          },
        ]
      : loadedGlobalRepos.map((repo) => ({
          repository: repo.fullName,
          projectId:
            projects.data === undefined || hasAmbiguousRepoName(repo.name)
              ? null
              : (projectForRepo(projects.data, repo)?.id ?? null),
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
  const olderSources = visibleStates.filter((state) => state.cursor !== null && (active === null || state.source === active));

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
    inspect({ kind: ref.kind as "issue" | "pr" | "gh-issue" | "commit", ref: ref.ref });
  };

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
  const ambiguousLoadedNames =
    scope.kind === "global"
      ? loadedGlobalRepos.filter((repo) => hasAmbiguousRepoName(repo.name)).map((repo) => repo.fullName)
      : fixedRepoName !== null && hasAmbiguousRepoName(fixedRepoName.slice(fixedRepoName.indexOf("/") + 1))
        ? [fixedRepoName]
        : [];
  const ambiguousNotice =
    ready && ambiguousLoadedNames.length > 0
      ? `Substrate activity is not shown for ${ambiguousLoadedNames.join(", ")}: the Substrate project mapping is by repository name and cannot distinguish duplicate names, so its rows would be misattributed. GitHub activity is unaffected.`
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
    <section aria-label="Activity" className="flex min-h-0 flex-1 flex-col">
      <div className="sticky top-0 z-10 shrink-0 bg-surface" data-testid="activity-toolbar">
        <SurfaceToolbar>
          <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
            <h1 className="truncate text-sm font-medium text-ink">{scope.kind === "global" ? "Global activity" : "Activity"}</h1>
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
      <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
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
        {scope.kind === "global" && repos.isError ? (
          <ErrorState title="Tracked repositories unavailable" error={repos.error} />
        ) : allDown ? (
          <ErrorState title="Activity sources unavailable" error={failures.map(failureDescription).join("\n")} />
        ) : loading ? (
          <LoadingState label="Loading activity" />
        ) : !ready ? (
          <LoadingState label="Loading activity" />
        ) : rows.length === 0 ? (
          accessibleRepos.length === 0 && scope.kind === "global" && filters.owners === null && filters.repositories === null ? (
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
          )
        ) : (
          <ol aria-label="Activity feed" className="flex flex-col">
            {rows.map((row) => (
              <ReferenceActionsProvider
                key={row.id}
                repo={row.repository ?? undefined}
                open={(reference) => inspect(reference)}
              >
                <FeedRow
                  row={row}
                  open={openId === row.id}
                  onToggle={() => setOpenId(openId === row.id ? null : row.id)}
                  onInspect={row.refs.some((r) => OPENABLE.has(r.kind)) ? () => inspectRow(row) : undefined}
                  onOpen={row.refs.some((r) => OPENABLE.has(r.kind)) ? () => openRow(row) : undefined}
                  href={externalHref(row)}
                />
              </ReferenceActionsProvider>
            ))}
            {olderSources.map((state) => (
              <li key={`older-${state.source}:${state.scope.repository}`} className="h-row">
                <ListRow
                  testId="activity-older"
                  leading={<Icon name="back" size="xs" className="shrink-0 text-ink-faint" />}
                  title={
                    <span className="text-xs text-ink-muted">
                      {`Load older ${SOURCE_LABEL[state.source].toLowerCase()} activity${scope.kind === "global" ? ` for ${state.scope.repository}` : ""}`}
                    </span>
                  }
                  onActivate={() => void loadOlder(state.scope, state.source as Exclude<ActivitySource, "jira">)}
                />
              </li>
            ))}
          </ol>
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
