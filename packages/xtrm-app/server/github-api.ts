// In-process GitHub reads for Console v2 (XTRM-1276).
//
// Console v2 used to proxy `/api/github` to Console v1. Console v1's materializer is what wrote
// ~41 GB of forensic rows into its own database, so keeping it running to answer a proxy kept the
// bleed going. This plugin answers the same paths from `api.github.com` directly, with no store of
// its own: the tracked repositories come from an operator config file
// (`server/github-registry.ts`), the credential is the shared chain (`GITHUB_TOKEN`, else
// `gh auth token`) read server-side, and the only state is one bounded, memory-only TTL cache.
//
// Drop-in backend: `src/adapters/github/live.ts` is unchanged, so every path below keeps the
// envelope the client already consumes — `{ data }` where it calls `getData()`, an unwrapped row
// where it calls `getRaw()`, `{ releases }` for releases, raw bytes for `raw-svg`. An unknown path
// answers 404 so the client's documented fallbacks (NOT_CONFIGURED, capabilities fallback,
// installations fallback) stay in force.
//
// Accepted degradations (ADR-003): the live events API exposes ~300 events per repository (3
// pages of 100), so Activity history is that window, and a push event's
// additions/deletions/changed_files/commit_count are null — GitHub only knows them after a compare
// call, which this route does not make. Null reads as unknown in the UI, never as zero.

import { execFile } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { createGithubAuth, defaultAppEnvFile, type GithubAuthService } from "./github-auth.ts";
import { canonicaliseRepos, defaultRegistryPath, loadRegistry, REPO_SLUG_RE, type GithubRegistry } from "./github-registry.ts";

const PREFIX = "/api/github";
/** Console v1's convention, kept so a test can point the plugin at a fake origin. */
const DEFAULT_API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
const UPSTREAM_TIMEOUT_MS = 10_000;
const TOKEN_TTL_MS = 60_000;
/** Console v1's PR-detail TTLs (`route-runtime.ts`): 60 s open, 10 min closed. */
const OPEN_DETAIL_TTL_MS = 60_000;
const CLOSED_DETAIL_TTL_MS = 600_000;
const DETAIL_CACHE_MAX = 200;
const EVENTS_PAGE = 100;
/** The live events API stops at 300 events per repository (three pages of 100). */
const MAX_EVENT_PAGES = 3;
/** `per_page` caps at 100 and `offset` is ignored: past 100 rows the only way is another page. */
const MAX_PAGES = 3;
const MAX_LIST_LIMIT = 100;
const MAX_ISSUE_LIMIT = 200;
const DOC_PATHS = new Set(["README.md", "CHANGELOG.md"]);
const REPORT_FILE_RE = /^[\w.-]{1,120}\.md$/;
/** `owner/name#number`; the repository segments are already slug-validated. */
const PR_PATH_RE = /^\/prs\/([^/]+)\/([^/]+)\/(\d{1,9})(\/detail|\/checks)?$/;
const ISSUE_PATH_RE = /^\/issues\/([^/]+)\/([^/]+)\/(\d{1,9})$/;
const REPO_CONTENT_RE = /^\/repo\/([^/]+)\/([^/]+)\/(markdown|raw-svg|reports)(?:\/([^/]+))?$/;

// --- wire shapes the client maps (src/adapters/github/live.ts, unmodified) ------------------

interface WireRepo {
  full_name: string;
  display_name: string;
  tracked: number;
  last_polled_at: string | null;
}

interface WireStats {
  full_name: string;
  pushes: number;
  prs_open: number;
  issues_open: number;
  last_event_at: string | null;
}

interface WireEvent {
  id: string;
  type: string;
  repo: string;
  branch: string | null;
  actor: string;
  action: string | null;
  title: string | null;
  body: string | null;
  url: string | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  commit_count: number | null;
  created_at: string;
}

interface WirePr {
  repo: string;
  number: number;
  title: string;
  body: string | null;
  state: string;
  author: string;
  url: string | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  comment_count: number | null;
  label_names: string | null;
  created_at: string;
  updated_at: string | null;
  merged_at: string | null;
  closed_at: string | null;
  head_ref: string | null;
  head_sha: string | null;
  base_ref: string | null;
  base_sha: string | null;
  draft: boolean;
}

interface WireIssue {
  repo: string;
  number: number;
  title: string;
  body: string | null;
  state: string;
  author: string;
  url: string;
  comment_count: number | null;
  label_names: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

interface WireRelease {
  id: number | string;
  repo_full_name: string;
  tag_name: string;
  name: string | null;
  body: string | null;
  author_login: string | null;
  published_at: string | null;
  html_url: string | null;
}

interface WireFile {
  content: string | null;
  sha: string | null;
  last_modified: string | null;
}

/** The GitHub payloads this file reads; only the fields it maps are named. */
interface GhUser {
  login?: string;
}
interface GhLabel {
  name?: string;
}
interface GhPull {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  user?: GhUser | null;
  html_url?: string | null;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  comments?: number;
  labels?: GhLabel[];
  draft?: boolean;
  created_at?: string;
  updated_at?: string;
  merged_at?: string | null;
  closed_at?: string | null;
  head?: { ref?: string; sha?: string } | null;
  base?: { ref?: string; sha?: string } | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
}
interface GhIssue {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  user?: GhUser | null;
  html_url?: string;
  comments?: number;
  labels?: GhLabel[];
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}
interface GhEvent {
  id?: string | number;
  type?: string;
  actor?: GhUser | null;
  repo?: { name?: string } | null;
  created_at?: string;
  payload?: {
    action?: string;
    ref?: string | null;
    ref_type?: string | null;
    head?: string | null;
    before?: string | null;
    commits?: Array<{ message?: string; sha?: string }>;
    pull_request?: { title?: string; body?: string | null; html_url?: string | null };
    issue?: { title?: string; body?: string | null; html_url?: string | null };
    release?: { name?: string | null; tag_name?: string; html_url?: string | null; body?: string | null };
    comment?: { html_url?: string | null; body?: string | null };
  };
}
interface GhRelease {
  id: number | string;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  author?: GhUser | null;
  published_at?: string | null;
  html_url?: string | null;
}
interface GhContents {
  content?: string;
  encoding?: string;
  sha?: string;
  name?: string;
  path?: string;
  size?: number;
  type?: string;
}
interface GhReview {
  id?: number;
  user?: GhUser | null;
  state?: string;
  body?: string | null;
  submitted_at?: string | null;
  html_url?: string | null;
}
interface GhReviewComment {
  id?: number;
  user?: GhUser | null;
  body?: string | null;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  in_reply_to_id?: number | null;
  diff_hunk?: string | null;
  html_url?: string | null;
  created_at?: string;
  updated_at?: string | null;
}
interface GhCheckRuns {
  check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
}
interface GhCombinedStatus {
  state?: string;
  statuses?: Array<{ context?: string; state?: string }>;
}

// --- credential ------------------------------------------------------------------------------

export interface GithubCredential {
  token: string;
  /** `user` (per-user sign-in), or the shared chain (`env`, `gh`); reported nowhere, kept so a
   * failure can name the chain without the value. */
  source: "user" | "env" | "gh";
}

const ghAuthToken = (): Promise<string | null> =>
  new Promise((done) => {
    execFile("gh", ["auth", "token"], { timeout: 5_000 }, (error, stdout) => done(error ? null : stdout.trim() || null));
  });

/**
 * The shared credential chain Console v1 already used (`GITHUB_TOKEN`, else `gh auth token`).
 * Reads prefer the per-user token from `server/github-auth.ts`; this chain is the zero-setup
 * fallback, `auth_source: "shared"`, and every read through it is read-only.
 */
export async function resolveCredential(env: NodeJS.ProcessEnv = process.env, runGh: () => Promise<string | null> = ghAuthToken): Promise<GithubCredential | null> {
  const fromEnv = env.GITHUB_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };
  const fromGh = await runGh();
  return fromGh ? { token: fromGh, source: "gh" } : null;
}

// --- mapping ---------------------------------------------------------------------------------

/** `refs/heads/x` -> `x`; a tag or a bare ref passes through. */
export function branchOf(ref: string | null | undefined): string | null {
  if (typeof ref !== "string" || ref.length === 0) return null;
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

const firstLine = (value: string | null | undefined): string | null => {
  if (typeof value !== "string") return null;
  const line = value.split("\n")[0]?.trim();
  return line ? line : null;
};

const labelNames = (labels: GhLabel[] | undefined): string | null => {
  const names = (labels ?? []).map((label) => label.name).filter((name): name is string => typeof name === "string" && name.length > 0);
  return names.length > 0 ? JSON.stringify(names) : null;
};

export function mapPrRow(repo: string, raw: GhPull): WirePr {
  return {
    repo,
    number: raw.number,
    title: raw.title ?? "",
    body: raw.body ?? null,
    state: raw.merged_at ? "merged" : raw.state === "closed" ? "closed" : "open",
    author: raw.user?.login ?? "—",
    url: raw.html_url ?? null,
    // The list payload carries no diff counters; the single-PR payload does.
    additions: raw.additions ?? null,
    deletions: raw.deletions ?? null,
    changed_files: raw.changed_files ?? null,
    comment_count: raw.comments ?? null,
    label_names: labelNames(raw.labels),
    created_at: raw.created_at ?? new Date(0).toISOString(),
    updated_at: raw.updated_at ?? null,
    merged_at: raw.merged_at ?? null,
    closed_at: raw.closed_at ?? null,
    head_ref: raw.head?.ref ?? null,
    head_sha: raw.head?.sha ?? null,
    base_ref: raw.base?.ref ?? null,
    base_sha: raw.base?.sha ?? null,
    draft: raw.draft === true,
  };
}

export function mapIssueRow(repo: string, raw: GhIssue): WireIssue {
  return {
    repo,
    number: raw.number,
    title: raw.title ?? "",
    body: raw.body ?? null,
    state: raw.state === "closed" ? "closed" : "open",
    author: raw.user?.login ?? "—",
    url: raw.html_url ?? `https://github.com/${repo}/issues/${raw.number}`,
    comment_count: raw.comments ?? null,
    label_names: labelNames(raw.labels),
    created_at: raw.created_at ?? new Date(0).toISOString(),
    updated_at: raw.updated_at ?? raw.created_at ?? new Date(0).toISOString(),
    closed_at: raw.closed_at ?? null,
  };
}

export function mapEventRow(raw: GhEvent): WireEvent | null {
  const id = raw.id === undefined ? null : String(raw.id);
  const created = raw.created_at;
  const repo = raw.repo?.name;
  if (!id || !created || !repo) return null;
  const payload = raw.payload ?? {};
  const pushed = payload.commits ?? [];
  const head = pushed.at(-1);
  const url =
    payload.pull_request?.html_url ?? payload.issue?.html_url ?? payload.release?.html_url ?? payload.comment?.html_url ?? (payload.head ? `https://github.com/${repo}/commit/${payload.head}` : null);
  return {
    id,
    type: raw.type ?? "UnknownEvent",
    repo,
    branch: branchOf(payload.ref),
    actor: raw.actor?.login ?? "—",
    action: payload.action ?? null,
    title: payload.pull_request?.title ?? payload.issue?.title ?? payload.release?.name ?? firstLine(head?.message) ?? null,
    body: payload.pull_request?.body ?? payload.issue?.body ?? payload.release?.body ?? payload.comment?.body ?? null,
    url,
    // A push's counters need a compare call this route does not make: unknown, never 0.
    additions: null,
    deletions: null,
    changed_files: null,
    commit_count: null,
    created_at: created,
  };
}

export function mapReleaseRow(repo: string, raw: GhRelease): WireRelease {
  return {
    id: raw.id,
    repo_full_name: repo,
    tag_name: raw.tag_name,
    name: raw.name ?? null,
    body: raw.body ?? null,
    author_login: raw.author?.login ?? null,
    published_at: raw.published_at ?? null,
    html_url: raw.html_url ?? null,
  };
}

export type CheckState = "success" | "failure" | "pending" | "none";

const FAILING = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const PASSING = new Set(["success", "neutral", "skipped"]);

/** The aggregate the client's `asCheckState` reads: `success` | `failure` | `pending` | `none`. */
export function aggregateChecks(runs: GhCheckRuns | null, combined: GhCombinedStatus | null): CheckState {
  const list = runs?.check_runs ?? [];
  if (list.length > 0) {
    if (list.some((run) => run.conclusion != null && FAILING.has(run.conclusion))) return "failure";
    if (list.some((run) => run.status !== "completed")) return "pending";
    if (list.every((run) => run.conclusion != null && PASSING.has(run.conclusion))) return "success";
    return "pending";
  }
  const state = combined?.state;
  if (state === "success" || state === "failure" || state === "pending") return state;
  return "none";
}

function checkNames(runs: GhCheckRuns | null, combined: GhCombinedStatus | null): Array<{ name: string }> {
  const fromRuns = (runs?.check_runs ?? []).map((run) => run.name).filter((name): name is string => typeof name === "string" && name.length > 0);
  if (fromRuns.length > 0) return fromRuns.map((name) => ({ name }));
  return (combined?.statuses ?? []).map((row) => row.context).filter((name): name is string => typeof name === "string").map((name) => ({ name }));
}

// --- plugin ----------------------------------------------------------------------------------

export interface GithubApiOptions {
  /** Defaults to `XTRM_GITHUB_API_BASE_URL`, then `https://api.github.com`. */
  apiBase?: string;
  /** Defaults to `XTRM_GITHUB_REPOS`, then `~/.config/xtrm/github-repos.json`. */
  registryPath?: string;
  fetchImpl?: typeof fetch;
  /** Credential resolution seam; production uses the shared chain. */
  credential?: () => Promise<GithubCredential | null>;
  /** Per-user sign-in seam; production builds one from the environment (`server/github-auth.ts`). */
  auth?: GithubAuthService;
  now?: () => number;
}

/** The answer a read produces, before it becomes a response. */
interface Answer {
  status: number;
  body: unknown;
}

class GithubStatus extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GithubStatus";
    this.status = status;
  }
}

const intParam = (raw: string | null, fallback: number, max: number): number => {
  const value = raw === null ? fallback : Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.trunc(value), max));
};

const offsetParam = (raw: string | null): number => {
  const value = raw === null ? 0 : Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
};

/** A `repo` query param as `owner/name`, or null when it is not a repository slug. */
export function repoParam(raw: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return REPO_SLUG_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** A content path the `raw-svg` route may read: relative, no traversal, and an SVG file. */
export function svgPathParam(raw: string | null): string | null {
  if (typeof raw !== "string") return null;
  const path = raw.trim().replace(/^\/+/, "");
  if (!path.endsWith(".svg") || path.includes("..") || !/^[\w./-]{1,400}$/.test(path)) return null;
  return path;
}

export function githubApi(opts: GithubApiOptions = {}): Plugin {
  const apiBase = (opts.apiBase ?? process.env.XTRM_GITHUB_API_BASE_URL ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const registryPath = opts.registryPath ?? defaultRegistryPath();
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const readCredential = opts.credential ?? (() => resolveCredential());
  // Sign-in is served here, not by Console v1 (XTRM-1276). A signed-in user token also takes over
  // reads, so attribution and the user's own rate limit apply; the shared chain stays the fallback.
  let sharedTokenAvailable: () => Promise<boolean> = async () => false;
  const auth = opts.auth ?? createGithubAuth({
    fetchImpl: doFetch,
    now,
    // A supervised serve reads the App identifiers from the operator file (README, sign-in section).
    envFile: defaultAppEnvFile(),
    hasSharedToken: () => sharedTokenAvailable(),
  });

  // One bounded, memory-only cache: PR details (the expensive fan-out) and resolved credentials.
  // Nothing here is written to disk and nothing survives the process.
  const details = new Map<string, { at: number; closed: boolean; value: unknown }>();
  const rememberDetail = (key: string, closed: boolean, value: unknown): void => {
    if (details.size >= DETAIL_CACHE_MAX) {
      const oldest = details.keys().next().value;
      if (oldest !== undefined) details.delete(oldest);
    }
    details.set(key, { at: now(), closed, value });
  };
  const cachedDetail = (key: string): unknown | undefined => {
    const hit = details.get(key);
    if (!hit) return undefined;
    const ttl = hit.closed ? CLOSED_DETAIL_TTL_MS : OPEN_DETAIL_TTL_MS;
    if (now() - hit.at > ttl) {
      details.delete(key);
      return undefined;
    }
    return hit.value;
  };
  let credential: { value: GithubCredential; at: number } | null = null;
  const currentCredential = async (): Promise<GithubCredential | null> => {
    const userToken = await auth.userToken();
    if (userToken) return { token: userToken, source: "user" };
    if (credential && now() - credential.at < TOKEN_TTL_MS) return credential.value;
    const value = await readCredential();
    // A failed resolution is not cached: `gh auth token` can fail on a transient timeout, so holding
    // the null for the TTL would keep answering 503 after the credential came back (ADR-003 §2).
    if (value) credential = { value, at: now() };
    else credential = null;
    return value;
  };
  // The auth service reports `auth_source: "shared"` only when reads can actually run; it asks this
  // probe, which reuses the cached shared-chain resolution above instead of re-spawning `gh`.
  sharedTokenAvailable = async () => (await currentCredential()) !== null;

  const loggedUnresolved = new Set<string>();
  const registry = async (): Promise<GithubRegistry> => {
    const loaded = loadRegistry(registryPath);
    if (loaded.error || loaded.repos.length === 0) return loaded;
    let found: GithubCredential | null = null;
    try {
      found = await currentCredential();
    } catch {
      found = null;
    }
    if (!found) return loaded;
    const canonical = await canonicaliseRepos(loaded.repos, { fetchImpl: doFetch, token: found.token, apiBase });
    const freshUnresolved = canonical.unresolved.filter((slug) => !loggedUnresolved.has(`404:${slug}`));
    if (freshUnresolved.length > 0) {
      for (const slug of freshUnresolved) loggedUnresolved.add(`404:${slug}`);
      console.log(`[github] registry slugs unresolved on GitHub (404, kept verbatim): ${freshUnresolved.join(", ")}`);
    }
    const freshTransient = canonical.transient.filter((slug) => !loggedUnresolved.has(`tmp:${slug}`));
    if (freshTransient.length > 0) {
      for (const slug of freshTransient) loggedUnresolved.add(`tmp:${slug}`);
      console.log(
        `[github] registry slug probes failed transiently (rate limit, 5xx, timeout or network; kept verbatim and re-probed on next load): ${freshTransient.join(", ")}`,
      );
    }
    return { ...loaded, repos: canonical.repos };
  };
  const initial = loadRegistry(registryPath);
  if (initial.error) console.log(`[github] ${initial.error}`);
  else if (initial.source === "none") console.log(`[github] no tracked-repository registry at ${registryPath}: /repos serves an empty list (set XTRM_GITHUB_REPOS or seed the file)`);
  // Warm the canonicalisation cache now so unresolved/transient slugs are
  // logged near startup instead of on the first /repos request. Probes are
  // memoised per slug, so the warm-up costs one probe set per process.
  void registry();

  /** One authenticated read against the API. The token never leaves this closure. */
  const request = async (path: string, token: string | null, accept = "application/vnd.github+json"): Promise<Response> => {
    const headers: Record<string, string> = { accept, "user-agent": "xtrm-console-v2" };
    if (token) headers.authorization = `Bearer ${token}`;
    headers["x-github-api-version"] = API_VERSION;
    return doFetch(new URL(`${apiBase}${path}`), { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  };

  const readJson = async <T>(path: string, token: string | null): Promise<T> => {
    let response: Response;
    try {
      response = await request(path, token);
    } catch {
      throw new GithubStatus(502, "github read failed");
    }
    if (response.status === 404) throw new GithubStatus(404, "github resource not found");
    if (response.status === 401 || response.status === 403) throw new GithubStatus(502, "github rejected the credential");
    if (response.status < 200 || response.status >= 300) throw new GithubStatus(502, `github read failed (${response.status})`);
    try {
      return (await response.json()) as T;
    } catch {
      throw new GithubStatus(502, "github returned an unreadable body");
    }
  };

  const withToken = async <T>(load: (token: string) => Promise<T>): Promise<T> => {
    const found = await currentCredential();
    if (!found) throw new GithubStatus(503, "github credential unavailable");
    return load(found.token);
  };

  const repoPath = (repo: string, suffix: string): string => `/repos/${repo}${suffix}`;

  /**
   * Up to `want` rows, page by page. GitHub caps `per_page` at 100 and ignores `offset`, so a
   * larger request has to walk pages; the walk is bounded because the console never loads a whole
   * history and a bounded read cannot hang the surface.
   */
  const fetchPages = async <T>(path: string, want: number, token: string): Promise<T[]> => {
    const perPage = Math.max(1, Math.min(want, MAX_LIST_LIMIT));
    const pages = Math.max(1, Math.min(MAX_PAGES, Math.ceil(want / MAX_LIST_LIMIT)));
    const rows: T[] = [];
    for (let page = 1; page <= pages; page += 1) {
      const batch = await readJson<T[]>(`${path}${path.includes("?") ? "&" : "?"}per_page=${perPage}&page=${page}`, token);
      if (!Array.isArray(batch)) throw new GithubStatus(502, "github returned an unexpected page");
      rows.push(...batch);
      if (batch.length < perPage) break;
    }
    return rows;
  };

  /** One repository's live events, mapped; the live window is all GitHub exposes (ADR-003). */
  const eventPages = async (repo: string, limit: number, token: string): Promise<WireEvent[]> => {
    const wanted = Math.min(limit, EVENTS_PAGE * MAX_EVENT_PAGES);
    const batch = await fetchPages<GhEvent>(`${repoPath(repo, "/events")}`, wanted, token);
    return batch.map(mapEventRow).filter((row): row is WireEvent => row !== null).slice(0, wanted);
  };

  const pullPages = (repo: string, state: "open" | "closed", want: number, token: string): Promise<GhPull[]> =>
    fetchPages<GhPull>(`${repoPath(repo, "/pulls")}?state=${state}&sort=updated&direction=desc`, Math.max(1, want), token);

  /** `/prs` keeps Console v1's column semantics: `closed` excludes merged, `all` omits the param. */
  const listPulls = async (url: URL, token: string): Promise<Answer> => {
    const repo = repoParam(url.searchParams.get("repo"));
    if (!repo) throw new GithubStatus(400, "expected ?repo=owner/name");
    const limit = intParam(url.searchParams.get("limit"), MAX_LIST_LIMIT, MAX_LIST_LIMIT);
    const offset = offsetParam(url.searchParams.get("offset"));
    const state = url.searchParams.get("state");
    const mergedOnly = state === "merged";
    const rows =
      state === "open"
        ? await pullPages(repo, "open", limit + offset, token)
        : state === "closed" || mergedOnly
          ? (await pullPages(repo, "closed", limit + offset, token)).filter((row) => (mergedOnly ? row.merged_at != null : row.merged_at == null))
          : [...(await pullPages(repo, "open", MAX_LIST_LIMIT, token)), ...(await pullPages(repo, "closed", MAX_LIST_LIMIT, token))];
    const mapped = rows
      .map((row) => mapPrRow(repo, row))
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
      .slice(offset, offset + limit);
    return { status: 200, body: { data: mapped, limit, offset } };
  };

  const prDetail = async (repo: string, number: number, token: string): Promise<Answer> => {
    const key = `${repo}#${number}`;
    const cached = cachedDetail(key);
    if (cached !== undefined) return { status: 200, body: cached };

    const base = repoPath(repo, `/pulls/${number}`);
    const section = async <T>(load: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
      try {
        return { ok: true, value: await load() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "github read failed" };
      }
    };
    const errors: Record<string, string> = {};
    const [pull, comments, reviews, reviewComments, commits, files] = await Promise.all([
      section(() => readJson<GhPull>(base, token)),
      section(() => readJson<GhIssue[]>(`${repoPath(repo, `/issues/${number}/comments`)}?per_page=100`, token)),
      section(() => readJson<GhReview[]>(`${base}/reviews?per_page=100`, token)),
      section(() => readJson<GhReviewComment[]>(`${base}/comments?per_page=100`, token)),
      section(() => readJson<Array<{ sha?: string }>>(`${base}/commits?per_page=100`, token)),
      section(() => readJson<Array<{ filename?: string; status?: string; additions?: number; deletions?: number }>>(`${base}/files?per_page=100`, token)),
    ]);
    if (!pull.ok) throw new GithubStatus(pull.error.includes("not found") ? 404 : 502, pull.error);

    const pr = mapPrRow(repo, pull.value);
    if (!comments.ok) errors.comments = comments.error;
    if (!reviews.ok) errors.reviews = reviews.error;
    if (!reviewComments.ok) errors.review_comments = reviewComments.error;
    if (!commits.ok) errors.commits = commits.error;
    if (!files.ok) errors.files = files.error;

    const value = {
      pr,
      ...(comments.ok
        ? {
            comments: comments.value.map((row) => ({
              id: row.number ?? 0,
              author: row.user?.login ?? "—",
              body: row.body ?? null,
              html_url: row.html_url ?? null,
              created_at: row.created_at ?? new Date(0).toISOString(),
              updated_at: row.updated_at ?? null,
            })),
          }
        : {}),
      reviews: reviews.ok
        ? reviews.value.map((row) => ({
            id: row.id ?? 0,
            author: row.user?.login ?? "—",
            state: row.state ?? "COMMENTED",
            body: row.body ?? null,
            html_url: row.html_url ?? null,
            submitted_at: row.submitted_at ?? null,
          }))
        : [],
      ...(reviewComments.ok
        ? {
            review_comments: reviewComments.value.map((row) => ({
              id: row.id ?? 0,
              author: row.user?.login ?? "—",
              body: row.body ?? null,
              path: row.path ?? "—",
              line: row.line ?? null,
              original_line: row.original_line ?? null,
              in_reply_to_id: row.in_reply_to_id ?? null,
              diff_hunk: row.diff_hunk ?? null,
              html_url: row.html_url ?? null,
              created_at: row.created_at ?? new Date(0).toISOString(),
              updated_at: row.updated_at ?? null,
            })),
          }
        : {}),
      commits: commits.ok ? commits.value.map((row) => ({ sha: row.sha ?? "" })) : [],
      files: files.ok
        ? files.value.map((row) => ({ filename: row.filename ?? "—", status: row.status ?? "modified", additions: row.additions ?? 0, deletions: row.deletions ?? 0 }))
        : [],
      errors,
      cached_at: new Date(now()).toISOString(),
    };
    // Console v1's TTL split: an open PR is worth re-reading sooner than a closed one.
    rememberDetail(key, pull.value.state === "closed" || pull.value.merged_at != null, value);
    return { status: 200, body: value };
  };

  const prChecks = async (repo: string, number: number, token: string): Promise<Answer> => {
    const pull = await readJson<GhPull>(repoPath(repo, `/pulls/${number}`), token);
    const sha = pull.head?.sha ?? null;
    let runs: GhCheckRuns | null = null;
    let combined: GhCombinedStatus | null = null;
    if (sha) {
      const [runsRead, statusRead] = await Promise.allSettled([
        readJson<GhCheckRuns>(repoPath(repo, `/commits/${sha}/check-runs`), token),
        readJson<GhCombinedStatus>(repoPath(repo, `/commits/${sha}/status`), token),
      ]);
      if (runsRead.status === "fulfilled") runs = runsRead.value;
      if (statusRead.status === "fulfilled") combined = statusRead.value;
    }
    return {
      status: 200,
      body: {
        state: aggregateChecks(runs, combined),
        checks: checkNames(runs, combined),
        head_sha: sha,
        mergeable: pull.mergeable ?? null,
        mergeable_state: pull.mergeable_state ?? null,
        cached_at: new Date(now()).toISOString(),
      },
    };
  };

  const listIssues = async (url: URL, token: string): Promise<Answer> => {
    const repo = repoParam(url.searchParams.get("repo"));
    if (!repo) throw new GithubStatus(400, "expected ?repo=owner/name");
    const limit = intParam(url.searchParams.get("limit"), MAX_ISSUE_LIMIT, MAX_ISSUE_LIMIT);
    const offset = offsetParam(url.searchParams.get("offset"));
    const state = url.searchParams.get("state") === "closed" ? "closed" : url.searchParams.get("state") === "open" ? "open" : "all";
    // The issues API also lists pull requests, which are dropped below, so a page is read with
    // headroom: asking for exactly `limit` would return fewer real issues than the caller asked for.
    const rows = await fetchPages<GhIssue>(`${repoPath(repo, "/issues")}?state=${state}&sort=updated&direction=desc`, Math.min(limit + MAX_LIST_LIMIT, MAX_ISSUE_LIMIT + MAX_LIST_LIMIT), token);
    const mapped = rows
      .filter((row) => row.pull_request === undefined)
      .map((row) => mapIssueRow(repo, row))
      .slice(offset, offset + limit);
    return { status: 200, body: { data: mapped } };
  };

  /** A document, or an explicit absent one: the client renders a null content as "not present". */
  const docFile = async (repo: string, path: string, token: string): Promise<WireFile> => {
    let contents: GhContents;
    try {
      contents = await readJson<GhContents>(repoPath(repo, `/contents/${path}`), token);
    } catch (error) {
      if (error instanceof GithubStatus && error.status === 404) return { content: null, sha: null, last_modified: null };
      throw error;
    }
    const content = typeof contents.content === "string" && contents.encoding === "base64" ? Buffer.from(contents.content, "base64").toString("utf8") : null;
    let lastModified: string | null = null;
    try {
      const commits = await readJson<Array<{ commit?: { committer?: { date?: string }; author?: { date?: string } } }>>(`${repoPath(repo, "/commits")}?path=${encodeURIComponent(path)}&per_page=1`, token);
      lastModified = commits[0]?.commit?.committer?.date ?? commits[0]?.commit?.author?.date ?? null;
    } catch {
      // The stamp is decoration; a failed read leaves it unknown rather than failing the document.
      lastModified = null;
    }
    return { content, sha: contents.sha ?? null, last_modified: lastModified };
  };

  const listReports = async (repo: string, token: string): Promise<Answer> => {
    let entries: GhContents[];
    try {
      entries = await readJson<GhContents[]>(repoPath(repo, "/contents/.xtrm/reports"), token);
    } catch (error) {
      // A repository that never wrote a session report is normal, not a failed read.
      if (error instanceof GithubStatus && error.status === 404) return { status: 200, body: { data: [] } };
      throw error;
    }
    if (!Array.isArray(entries)) throw new GithubStatus(502, "github returned an unexpected directory listing");
    const rows = entries
      .filter((entry) => entry.type === "file" && typeof entry.name === "string" && REPORT_FILE_RE.test(entry.name))
      .map((entry) => ({ name: entry.name ?? "", path: entry.path ?? `.xtrm/reports/${entry.name}`, sha: entry.sha ?? "", size: entry.size ?? 0 }));
    return { status: 200, body: { data: rows } };
  };

  const rawSvg = async (repo: string, path: string, ref: string | null, token: string): Promise<{ raw: Buffer; type: string }> => {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const contents = await readJson<GhContents>(repoPath(repo, `/contents/${path}${query}`), token);
    if (typeof contents.content !== "string") throw new GithubStatus(502, "github returned an unreadable file");
    return { raw: Buffer.from(contents.content, "base64"), type: "image/svg+xml" };
  };

  // --- per-user sign-in routes (XTRM-404 shapes) ------------------------------------------------
  // The client poll cycle is status-only while pending: `startDevice` returns the pending status and
  // the backend polls GitHub itself, so no token or device_code ever reaches the browser.
  const signIn = async (url: URL, path: string, method: string): Promise<Answer> => {
    const mutation = method === "POST";
    if (path === "/auth/status" && !mutation) return { status: 200, body: await auth.status() };
    if (path === "/auth/device/start" && mutation) {
      const status = await auth.startDevice();
      if (status.state === "not_configured") return { status: 400, body: { error: "not_configured", message: "XTRM_GITHUB_APP_CLIENT_ID is not set" } };
      if (status.state === "error") return { status: 502, body: { error: status.error?.code ?? "error", message: status.error?.message ?? "the device flow could not start" } };
      return { status: 202, body: status };
    }
    if (path === "/auth/device/cancel" && mutation) return { status: 200, body: await auth.cancelDevice() };
    if (path === "/auth/signout" && mutation) return { status: 200, body: await auth.signOut() };
    if (path === "/auth/installations" && !mutation) return { status: 200, body: await auth.installations() };
    if (path === "/capabilities" && !mutation) {
      const repo = repoParam(url.searchParams.get("repo"));
      if (!repo) throw new GithubStatus(400, "expected ?repo=owner/name");
      const capabilities = await auth.capabilities(repo);
      // Without a user token the client's documented 404 fallback (installed, full reads) stays in force.
      if (!capabilities) throw new GithubStatus(404, "capabilities require a signed-in user");
      return { status: 200, body: capabilities };
    }
    throw new GithubStatus(404, "unknown github path");
  };

  /** The only non-GET routes: sign-in mutations. Everything else is a read. */
  const SIGN_IN_MUTATIONS = new Set(["/auth/device/start", "/auth/device/cancel", "/auth/signout"]);

  const handle = async (url: URL, method: string): Promise<Answer | { raw: Buffer; type: string }> => {
    const path = url.pathname.slice(PREFIX.length);
    if (method !== "GET" && !SIGN_IN_MUTATIONS.has(path)) throw new GithubStatus(404, "unknown github path");

    // --- per-user sign-in (XTRM-404 shapes; served here since Console v1 retired) -----------------
    if (path.startsWith("/auth/") || path === "/capabilities") {
      return signIn(url, path, method);
    }

    // The registry is the only source that needs no credential: an unseeded file is an empty list.
    if (path === "/repos") {
      const { repos, error } = await registry();
      // A registry corrupted after startup would otherwise answer an empty repository list with no
      // signal at all beyond the one startup line.
      if (error) console.log(`[github] /repos served from an unreadable registry: ${error}`);
      const rows: WireRepo[] = repos.map((fullName) => ({ full_name: fullName, display_name: fullName.split("/")[1] ?? fullName, tracked: 1, last_polled_at: null }));
      return { status: 200, body: { data: rows } };
    }
    if (path === "/repos/stats") {
      const { repos, error } = await registry();
      if (error) console.log(`[github] /repos/stats served from an unreadable registry: ${error}`);
      return withToken(async (token) => {
        const rows: WireStats[] = [];
        const pages = await Promise.allSettled(repos.map((repo) => eventPages(repo, EVENTS_PAGE, token)));
        pages.forEach((page, index) => {
          const repo = repos[index];
          if (!repo) return;
          if (page.status !== "fulfilled") {
            // A renamed, deleted or unauthorized repository drops out of this route while /repos
            // still lists it; say so rather than letting the row vanish in silence.
            console.log(`[github] /repos/stats skipped ${repo}: ${page.reason instanceof Error ? page.reason.message : String(page.reason)}`);
            return;
          }
          const events = page.value;
          // Console v1's meaning (packages/core/src/github/store.ts getRepoStats): a 24-hour window,
          // and `opened` only for the PR and issue counters. The sidebar renders these as
          // "N PR events (24h)", so counting every action over the whole fetched span inflates them:
          // the 100-event span here measures about ten days on an active repository.
          const since = Date.now() - 24 * 60 * 60 * 1000;
          const recent = (type: string, action?: string) =>
            events.filter(
              (event) =>
                event.type === type &&
                (action === undefined || event.action === action) &&
                Date.parse(event.created_at) >= since,
            ).length;
          rows.push({
            full_name: repo,
            pushes: recent("PushEvent"),
            prs_open: recent("PullRequestEvent", "opened"),
            issues_open: recent("IssuesEvent", "opened"),
            last_event_at: events.map((event) => event.created_at).sort().at(-1) ?? null,
          });
        });
        return { status: 200, body: { data: rows } };
      });
    }
    if (path === "/events") {
      const repo = repoParam(url.searchParams.get("repos") ?? url.searchParams.get("repo"));
      if (!repo) throw new GithubStatus(400, "expected ?repos=owner/name");
      const limit = intParam(url.searchParams.get("limit"), 200, EVENTS_PAGE * MAX_EVENT_PAGES);
      return withToken(async (token) => ({ status: 200, body: { data: await eventPages(repo, limit, token) } }));
    }
    if (path === "/prs") return withToken((token) => listPulls(url, token));
    const prMatch = PR_PATH_RE.exec(path);
    if (prMatch) {
      const [, owner, name, rawNumber, kind] = prMatch;
      const repo = `${owner}/${name}`;
      if (!REPO_SLUG_RE.test(repo)) throw new GithubStatus(404, "unknown github path");
      const number = Number(rawNumber);
      if (kind === "/detail") return withToken((token) => prDetail(repo, number, token));
      if (kind === "/checks") return withToken((token) => prChecks(repo, number, token));
      return withToken(async (token) => ({ status: 200, body: mapPrRow(repo, await readJson<GhPull>(repoPath(repo, `/pulls/${number}`), token)) }));
    }
    if (path === "/issues") return withToken((token) => listIssues(url, token));
    const issueMatch = ISSUE_PATH_RE.exec(path);
    if (issueMatch) {
      const [, owner, name, rawNumber] = issueMatch;
      const repo = `${owner}/${name}`;
      if (!REPO_SLUG_RE.test(repo)) throw new GithubStatus(404, "unknown github path");
      return withToken(async (token) => ({ status: 200, body: mapIssueRow(repo, await readJson<GhIssue>(repoPath(repo, `/issues/${Number(rawNumber)}`), token)) }));
    }
    if (path === "/releases") {
      const repo = repoParam(url.searchParams.get("repo"));
      if (!repo) throw new GithubStatus(400, "expected ?repo=owner/name");
      const limit = intParam(url.searchParams.get("limit"), MAX_LIST_LIMIT, MAX_LIST_LIMIT);
      return withToken(async (token) => {
        const rows = await readJson<GhRelease[]>(`${repoPath(repo, "/releases")}?per_page=${limit}`, token);
        if (!Array.isArray(rows)) throw new GithubStatus(502, "github returned an unexpected release page");
        return { status: 200, body: { releases: rows.map((row) => mapReleaseRow(repo, row)) } };
      });
    }
    const contentMatch = REPO_CONTENT_RE.exec(path);
    if (contentMatch) {
      const [, owner, name, kind, file] = contentMatch;
      const repo = `${owner}/${name}`;
      if (!REPO_SLUG_RE.test(repo)) throw new GithubStatus(404, "unknown github path");
      if (kind === "markdown") {
        const docPath = url.searchParams.get("path") ?? "";
        // Console v1 served exactly these two documents and rejected anything else with a 400.
        if (!DOC_PATHS.has(docPath)) throw new GithubStatus(400, "only README.md and CHANGELOG.md are served");
        return withToken(async (token) => ({ status: 200, body: await docFile(repo, docPath, token) }));
      }
      if (kind === "raw-svg") {
        const svgPath = svgPathParam(url.searchParams.get("path"));
        if (!svgPath) throw new GithubStatus(400, "expected ?path=<file>.svg");
        const ref = url.searchParams.get("ref");
        return withToken((token) => rawSvg(repo, svgPath, ref, token));
      }
      if (file !== undefined) {
        if (!REPORT_FILE_RE.test(file)) throw new GithubStatus(400, "expected a report filename");
        return withToken(async (token) => ({ status: 200, body: await docFile(repo, `.xtrm/reports/${file}`, token) }));
      }
      return withToken((token) => listReports(repo, token));
    }
    // Unknown paths stay 404 so the client's documented fallbacks remain in force.
    throw new GithubStatus(404, "unknown github path");
  };

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };

  const serve = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const url = new URL(req.url ?? "/", "http://local");
    if (!url.pathname.startsWith(`${PREFIX}/`) && url.pathname !== PREFIX) return next();
    if (req.method !== "GET" && req.method !== "POST") {
      json(res, 404, { error: "unknown github path" });
      return;
    }
    handle(url, req.method ?? "GET")
      .then((answer) => {
        if ("raw" in answer) {
          res.statusCode = 200;
          res.setHeader("content-type", answer.type);
          res.setHeader("cache-control", "private, max-age=60");
          res.end(answer.raw);
          return;
        }
        json(res, answer.status, answer.body);
      })
      .catch((error: unknown) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (error instanceof GithubStatus) return json(res, error.status, { error: error.message });
        json(res, 502, { error: "github read failed" });
      });
  };

  return {
    name: "xtrm-github",
    configureServer: (server) => {
      void server.middlewares.use(serve);
      server.httpServer?.on("close", () => auth.dispose());
    },
    configurePreviewServer: (server) => {
      void server.middlewares.use(serve);
      server.httpServer?.on("close", () => auth.dispose());
    },
  };
}
