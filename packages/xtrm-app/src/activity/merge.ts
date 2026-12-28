// The merge layer (XTRM-757 gaps 2-6): ordering, row identity, counts, source
// filtering and the empty/error states. Pure functions only, so the surface
// renders exactly what a test can assert.

import type { ActivityRow, ActivityScope, ActivitySource, ActivitySourceState } from "./types.ts";

/** Newest first, then by id so two rows with the same timestamp never swap. */
export function sortActivity(rows: readonly ActivityRow[]): ActivityRow[] {
  return [...rows].sort((a, b) => (b.at - a.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Concatenate the per-source pages. Rows are deduped by id: a page re-read
 * after a refresh cannot double a row, and no source can shadow another.
 */
export function mergeActivity(pages: readonly ActivityRow[][]): ActivityRow[] {
  const seen = new Map<string, ActivityRow>();
  for (const page of pages) for (const row of page) if (!seen.has(row.id)) seen.set(row.id, row);
  return sortActivity([...seen.values()]);
}

/**
 * Event-type groups the global feed filters by. `push` covers releases too,
 * matching the shipped `push`/`release` KIND family (P1-B control group
 * "Pushes/releases").
 */
export type ActivityTypeGroup = "pr" | "review" | "issue" | "push" | "journal" | "other";

export type ActivityTimePreset = "all" | "24h" | "7d" | "30d";

export type ActivityFilterValue<T extends string> = T | readonly T[] | null;

export interface ActivityFilters {
  source?: ActivitySource | null;
  /** Owner login(s), matched against the repository's owner segment. */
  owner?: ActivityFilterValue<string>;
  /** Repository fullName(s), e.g. `xtrm-dev/xtrm`. */
  repository?: ActivityFilterValue<string>;
  /** Event-type group(s). An empty array matches nothing; null means unrestricted. */
  type?: ActivityFilterValue<ActivityTypeGroup>;
  /** Time window ending at `now`; null or "all" means the whole loaded set. */
  time?: ActivityTimePreset | null;
}

const HOUR_MS = 60 * 60 * 1000;
const TIME_PRESET_MS: Record<Exclude<ActivityTimePreset, "all">, number> = {
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
};

export function activityTypeGroup(kind: string): ActivityTypeGroup {
  if (kind.startsWith("journal.")) return "journal";
  if (kind.startsWith("pr.")) return "pr";
  if (kind.startsWith("review.") || kind === "issue_comment") return "review";
  if (kind.startsWith("issue.")) return "issue";
  if (kind === "push" || kind === "release") return "push";
  return "other";
}

function filterValues<T extends string>(value: ActivityFilterValue<T> | undefined): readonly T[] | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? [value] : value;
}

function matchesValue(actual: string | null, selected: readonly string[] | null, normalize: (v: string) => string = (v) => v.toLowerCase()): boolean {
  if (selected === null) return true;
  if (actual === null) return false;
  const normalized = normalize(actual);
  return selected.some((value) => normalize(value) === normalized);
}

function repositoryOwner(repository: string | null): string | null {
  if (repository === null) return null;
  const slash = repository.indexOf("/");
  return slash <= 0 ? null : repository.slice(0, slash);
}

function normalizePresetTime(time: ActivityTimePreset | null | undefined): Exclude<ActivityTimePreset, "all"> | null {
  if (time === null || time === undefined || time === "all") return null;
  return time;
}

/** Filter loaded rows by source, owner, repository, event-type group and time window. */
export function filterActivity(
  rows: readonly ActivityRow[],
  filters: ActivityFilters = {},
  now: number = Date.now(),
): ActivityRow[] {
  const source = filters.source ?? null;
  const owners = filterValues(filters.owner);
  const repositories = filterValues(filters.repository);
  const types = filterValues(filters.type);
  const preset = normalizePresetTime(filters.time);
  const cutoff = preset === null ? null : now - TIME_PRESET_MS[preset];
  return rows.filter((row) => {
    if (source !== null && row.source !== source) return false;
    if (!matchesValue(repositoryOwner(row.repository), owners)) return false;
    if (!matchesValue(row.repository, repositories)) return false;
    if (types !== null && !types.includes(activityTypeGroup(row.kind))) return false;
    if (cutoff !== null && row.at < cutoff) return false;
    return true;
  });
}

/** `null` means unavailable: the source failed or has not answered, so no count is known. */
export type ActivityCount = number | null;

export interface ActivityCounts {
  /** Total loaded matching rows across the sources that answered; null when every source is unavailable. */
  all: ActivityCount;
  bySource: Record<ActivitySource, ActivityCount>;
}

/**
 * Counts over the loaded rows matching every filter except `source`: the
 * source tabs must keep their numbers while one source is selected. A source
 * is `null` (rendered as an em dash, never `0`) only when every in-scope
 * state of it failed or is pending; one failing repository scope never blanks
 * the scopes that answered, and a scope excluded by the owner/repository
 * filters does not count toward unavailability. A source that answered and
 * has no matching loaded rows is a known `0`. Duplicate observations (same
 * row id) count once. Scope is optional on the state for callers that still
 * hold unscoped states; unscoped states always count as included.
 */
export function activityCounts(
  states: readonly (ActivitySourceState & { scope?: ActivityScope })[],
  filters: ActivityFilters = {},
  now: number = Date.now(),
): ActivityCounts {
  const owners = filterValues(filters.owner);
  const repositories = filterValues(filters.repository);
  const included = states.filter(
    (state) =>
      state.scope === undefined ||
      (matchesValue(repositoryOwner(state.scope.repository), owners) && matchesValue(state.scope.repository, repositories)),
  );
  const answered = new Set<ActivitySource>();
  const includedSources = new Set<ActivitySource>();
  for (const state of included) {
    includedSources.add(state.source);
    if (state.error === null && !state.pending) answered.add(state.source);
  }
  const loaded = new Map<string, ActivityRow>();
  for (const state of states) {
    if (state.error !== null || state.pending) continue;
    for (const row of state.rows) if (!loaded.has(row.id)) loaded.set(row.id, row);
  }
  const matching = filterActivity([...loaded.values()], { ...filters, source: null }, now);
  const bySource = { substrate: 0, github: 0, jira: 0 } as Record<ActivitySource, ActivityCount>;
  for (const source of ["substrate", "github", "jira"] as const) {
    bySource[source] =
      includedSources.has(source) && !answered.has(source)
        ? null
        : matching.reduce((count, row) => count + (row.source === source ? 1 : 0), 0);
  }
  const all = included.length > 0 && answered.size === 0 ? null : matching.length;
  return { all, bySource };
}

/** The sources the filter row offers: every live source, plus any that produced rows. */
export function filterSources(states: readonly ActivitySourceState[]): ActivitySource[] {
  const out: ActivitySource[] = [];
  for (const state of states) if (!out.includes(state.source)) out.push(state.source);
  return out;
}
