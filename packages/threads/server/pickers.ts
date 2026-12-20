// Read routes that feed the new-thread draft's pickers (XTRM-1163; design note XTRM-1078 §5.3, §6):
// GET /api/topology, /api/projects and /api/issues. Each runs a CLI through execFile (argv only) with a
// short cache, and maps its JSON to the few fields the pickers need.
//
// `sb` runs from the viewer's own checkout: with a remote Substrate, `sb project list` refuses to run
// outside a git checkout (verified 2026-11-28).
import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { tmuxArgs } from "./tmux.ts"

const execFileAsync = promisify(execFile)

export type Run = (file: string, args: string[], cwd?: string) => Promise<string>

const defaultRun: Run = async (file, args, cwd) =>
  (await execFileAsync(file, args, { cwd, timeout: 15_000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" })).stdout

let run: Run = defaultRun
/** Tests swap the CLI runner; `null` restores the real one and clears every cache. */
export function overridePickerRun(next: Run | null): void {
  run = next ?? defaultRun
  caches.clear()
  ghPausedUntil = 0
}

/** How long every GitHub read stops after GitHub answers with a rate limit (XTRM-1365). */
export const GH_RATE_LIMIT_PAUSE_MS = 15 * 60_000
/** A merged or closed PR changes rarely: its reads are kept this long instead of the open-PR TTL. */
export const TERMINAL_PR_TTL_MS = 30 * 60_000
let ghPausedUntil = 0
const RATE_LIMITED = /rate limit|HTTP 429|abuse detection/i

/** When GitHub reads may run again; 0 when they are not paused. */
export function githubPausedUntil(): number {
  return ghPausedUntil > Date.now() ? ghPausedUntil : 0
}

/**
 * Every `gh` spawn of this module goes through here (XTRM-1365). After a rate-limit answer no `gh`
 * process starts until the pause ends: a poller cannot spend the remaining quota or the host's CPU
 * on calls GitHub refuses anyway.
 */
async function gh(args: string[]): Promise<string> {
  if (ghPausedUntil > Date.now()) throw new Error("GitHub reads paused after a rate limit")
  if (ghPausedUntil) {
    ghPausedUntil = 0
    console.info("[threads] GitHub reads resumed after the rate-limit pause")
  }
  try {
    return await run("gh", args, SB_CWD)
  } catch (error) {
    const text = error instanceof Error ? `${error.message}\n${String((error as { stderr?: unknown }).stderr ?? "")}` : String(error)
    if (RATE_LIMITED.test(text) && ghPausedUntil <= Date.now()) {
      ghPausedUntil = Date.now() + GH_RATE_LIMIT_PAUSE_MS
      console.warn(`[threads] GitHub rate limit: every gh read paused until ${new Date(ghPausedUntil).toISOString()}`)
    }
    throw error
  }
}

/** How long a failed load is remembered before the next caller may spawn again (XTRM-1349). */
export const PICKER_FAILURE_BACKOFF_MS = 45_000
/** Hard bound on distinct cache keys (per-ref / per-PR reads) retained by this module. */
const MAX_CACHE_ENTRIES = 512

type CacheEntry = { value: Promise<unknown>; pending: boolean; expiresAt: number }
const caches = new Map<string, CacheEntry>()

/**
 * True single-flight + failure backoff (XTRM-1349):
 * - While a load is in flight every caller for the key shares that one promise, however long it
 *   takes — TTL is measured from settle, not from load start, so a slow ssh-backed page walk
 *   (issues/journalFeed) cannot admit a duplicate load merely by outliving its TTL.
 * - A success is then kept for `ttl`; a failure is kept (as the same rejected promise) for
 *   PICKER_FAILURE_BACKOFF_MS, so pollers do not respawn a failing sb/gh on every tick, and a
 *   fixed source is picked up once the backoff window passes.
 */
function cached<T>(key: string, ttl: number | ((value: T) => number), load: () => Promise<T>): Promise<T> {
  const hit = caches.get(key)
  if (hit && (hit.pending || Date.now() < hit.expiresAt)) {
    // LRU (XTRM-1365): a hit moves to the most-recent end, so eviction takes what nobody read,
    // not the stable entries every pass reads (the shared per-repository PR lists).
    caches.delete(key)
    caches.set(key, hit)
    return hit.value as Promise<T>
  }
  let value: Promise<T>
  try {
    value = load()
  } catch (error) {
    value = Promise.reject(error)
  }
  const entry: CacheEntry = { value, pending: true, expiresAt: Number.POSITIVE_INFINITY }
  caches.set(key, entry)
  // Bound retained keys: evict oldest settled entries (never an in-flight load, never the new one).
  while (caches.size > MAX_CACHE_ENTRIES) {
    const oldest = [...caches.entries()].find(([k, e]) => k !== key && !e.pending)
    if (!oldest) break
    caches.delete(oldest[0])
  }
  if (key.startsWith("inspector:")) {
    // Inspector payloads are the large ones: keep their tighter historical bound (200 settled keys).
    const settled = [...caches.entries()].filter(([k, e]) => k.startsWith("inspector:") && k !== key && !e.pending)
    for (const [old] of settled.slice(0, Math.max(0, settled.length - 199))) caches.delete(old)
  }
  value.then(
    (settled) => {
      if (caches.get(key) === entry) {
        entry.pending = false
        entry.expiresAt = Date.now() + (typeof ttl === "function" ? ttl(settled) : ttl)
      }
    },
    () => {
      if (caches.get(key) === entry) {
        entry.pending = false
        entry.expiresAt = Date.now() + PICKER_FAILURE_BACKOFF_MS
      }
    },
  )
  return value
}

const SB_CWD = process.cwd()

/** Unwraps the substrate-cli/v1 envelope (the console's live.ts `unwrap`). */
export function unwrap<T>(text: string): T {
  const envelope = JSON.parse(text) as { schema?: string; ok?: boolean; data?: T; error?: string; command?: string }
  if (envelope.schema !== "substrate-cli/v1") throw new Error(`unexpected sb envelope: ${envelope.schema}`)
  if (!envelope.ok || envelope.data === undefined) throw new Error(envelope.error ?? `${envelope.command} failed`)
  return envelope.data
}

export interface PickerProject {
  id: string
  prefix: string
  name: string
  gitRoots: string[]
}

/** The console's mapProjects (packages/xtrm-app/src/adapters/substrate/live.ts:124). */
export function mapProjects(
  projects: { id: string; prefix: string; name: string }[],
  links: { links: { gitRoot: string; projectId: string }[] },
): PickerProject[] {
  return projects.map((p) => ({
    id: p.id,
    prefix: p.prefix,
    name: p.name,
    gitRoots: links.links.filter((l) => l.projectId === p.id).map((l) => l.gitRoot),
  }))
}

export function projects(): Promise<PickerProject[]> {
  return cached("projects", 60_000, async () => {
    const [list, links] = await Promise.all([
      run("sb", ["project", "list", "--json"], SB_CWD),
      run("sb", ["project", "links", "--json"], SB_CWD),
    ])
    return mapProjects(unwrap(list), unwrap(links))
  })
}

/** The projection fields the picker shows (`sb issue query --json`, verified 2026-11-28). */
export interface PickerIssue {
  ref: string
  locator?: string
  title: string
  lifecycle: string
  readiness: string
  dispatchable: boolean
  claim: string
  blockedBy: string[]
  parentRef: string | null
  kind?: string
  priority?: number
  scrutiny?: string
  revision?: number
}

export function mapIssue(row: Record<string, any>): PickerIssue {
  return {
    ref: String(row.humanRef ?? row.locator ?? row.ref ?? ""),
    ...(typeof row.locator === "string" ? { locator: row.locator } : {}),
    title: String(row.title ?? ""),
    lifecycle: String(row.lifecycleState ?? row.lifecycle ?? "open"),
    readiness: String(row.readinessState ?? row.readiness ?? ""),
    dispatchable: row.dispatchable === true,
    claim: String(row.claimState ?? "none"),
    blockedBy: Array.isArray(row.blockedBy) ? row.blockedBy.map(String) : [],
    parentRef: typeof row.parentRef === "string" ? row.parentRef : null,
    ...(typeof row.kind === "string" && row.kind ? { kind: row.kind } : {}),
    ...(Number.isInteger(row.priority) && row.priority >= 0 && row.priority <= 4 ? { priority: row.priority } : {}),
    ...(typeof row.scrutiny === "string" && row.scrutiny ? { scrutiny: row.scrutiny } : {}),
    ...(Number.isInteger(row.revision) && row.revision >= 0 ? { revision: row.revision } : {}),
  }
}

const PROJECT_ID = /^prj_[a-z0-9_]{1,64}$/
const REF = /^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/
/** The console's board page (BOARD_PAGE_LIMIT, live.ts:442) and a hard stop against a runaway cursor. */
const PAGE = 500
const MAX_PAGES = 40

export function isProjectId(value: string): boolean {
  return PROJECT_ID.test(value)
}
export function isIssueRef(value: string): boolean {
  return REF.test(value)
}

/** Walks `sb issue query` 500 rows a page until hasMore is false (the console's listIssues, live.ts:467-481). */
export function issues(project: string): Promise<PickerIssue[]> {
  return cached(`issues:${project}`, 30_000, async () => {
    const out: PickerIssue[] = []
    let cursor: string | null = null
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const argv = ["issue", "query", "--project", project, "--limit", String(PAGE), "--json"]
      if (cursor) argv.push("--cursor", cursor)
      const data = unwrap<{ rows: Record<string, any>[]; hasMore?: boolean; nextCursor?: string | null; cursor?: string | null }>(
        await run("sb", argv, SB_CWD),
      )
      out.push(...data.rows.map(mapIssue))
      cursor = data.nextCursor ?? data.cursor ?? null
      if (!data.hasMore) return out
      if (!cursor) throw new Error("incomplete Substrate board")
    }
    throw new Error("Substrate board exceeded page limit")
  })
}

/**
 * One key, for a key typed from another project or a repo with no project (§5.3 Issue picker 3, 4).
 * `sb issue show --json` carries no project id; the client compares the key's prefix with the project's.
 */
export function issueByRef(ref: string): Promise<PickerIssue> {
  // Shares the inspector's `issue show` wire read (inspectorIssueWire, cached 60 s), so a ref the
  // presence/inspector paths already read costs no second spawn here.
  return cached(`issue-by-ref:${ref}`, 60_000, async () => {
    const row = await inspectorIssueWire(ref) as unknown as Record<string, any>
    return mapIssue({ ...row, humanRef: row.humanRef ?? ref, claimState: row.claim ? "held" : "none" })
  })
}

export interface TopologyWindow {
  session: string
  index: number
  name: string
  id: string
  panes: number
}
export interface PickerRole {
  name: string
  description: string
  category: string
  model: string | null
}
export interface Topology {
  windows: TopologyWindow[]
  roles: PickerRole[]
  /** Main-checkout roots of the live panes' working directories, for the Repo picker (§5.3). */
  repos: string[]
  /** Set when a source failed, so the picker can say why a list is empty. */
  errors: string[]
}

/** `<root>/.git` → `<root>`; a bare or unusual common dir is returned as is. */
export function rootOfCommonDir(commonDir: string): string {
  return commonDir.endsWith("/.git") ? commonDir.slice(0, -"/.git".length) : commonDir
}

/** A directory's main checkout (a worktree resolves to its main repository), cached per directory. */
export function mainRootOf(cwd: string): Promise<string | null> {
  return cached(`root:${cwd}`, 10 * 60_000, async () =>
    rootOfCommonDir((await run("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()),
  ).catch(() => null)
}

const WINDOW_FORMAT = ["#{session_name}", "#{window_index}", "#{window_name}", "#{window_id}", "#{window_panes}"].join("\t")

export function parseWindows(text: string): TopologyWindow[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [session, index, name, id, panes] = line.split("\t")
      return { session: session ?? "", index: Number(index), name: name ?? "", id: id ?? "", panes: Number(panes) }
    })
    .filter((w) => w.session && Number.isFinite(w.index))
}

export function mapRoles(data: unknown): PickerRole[] {
  const list = Array.isArray(data) ? data : Array.isArray((data as any)?.specialists) ? (data as any).specialists : []
  return list
    .filter((r: any) => typeof r?.name === "string")
    .map((r: any) => ({
      name: r.name,
      description: typeof r.description === "string" ? r.description : "",
      category: typeof r.category === "string" ? r.category : "other",
      model: typeof r.model === "string" ? r.model : null,
    }))
}

/** Every window on the viewer's own tmux server, read now (no cache). Rejects when tmux cannot be read. */
export async function liveWindows(): Promise<TopologyWindow[]> {
  return parseWindows(await run("tmux", tmuxArgs(["list-windows", "-a", "-F", WINDOW_FORMAT])))
}

/** Windows on the viewer's own tmux server (fresh), the specialist roles (cached 60 s) and the live repos. */
export async function topology(cwds: readonly string[] = []): Promise<Topology> {
  const errors: string[] = []
  const [windows, roles] = await Promise.all([
    liveWindows()
      .catch(() => {
        errors.push("tmux is not running on the viewer's socket")
        return [] as TopologyWindow[]
      }),
    cached("roles", 60_000, async () => mapRoles(JSON.parse(await run("specialists", ["list", "--json"])))).catch(() => {
      errors.push("specialists list failed")
      return [] as PickerRole[]
    }),
  ])
  const roots = await Promise.all([...new Set(cwds.filter((cwd) => cwd.startsWith("/")))].map(mainRootOf))
  const repos = [...new Set(roots.filter((root): root is string => !!root))].sort()
  return { windows, roles, repos, errors }
}

// --- Issue presence on the sidebar rows (XTRM-1301 follow-up) -------------------------------------
//
// What an agent holds or last journaled: one journal feed read covers every participant, one issue list
// read gives the titles, and a claim is one `issue show` per candidate ref (the CLI has no list-by-holder
// verb). All three run through `sb`, which here is remote over ssh (~830 ms a call), so every read is cached
// and the discovery pass reads only the last snapshot.

/** The rows of `sb journal feed --json` the sidebar needs. */
export interface FeedEntry {
  id?: string
  kind?: string
  summary?: string | null
  unreadable?: boolean
  issueRef: string
  participantId: string | null
  activationId: string | null
  createdAt: number
}

export function journalFeed(project: string): Promise<FeedEntry[]> {
  return cached(`feed:${project}`, 20_000, async () => {
    const data = unwrap<{ entries?: Record<string, unknown>[] }>(
      await run("sb", ["journal", "feed", "--project", project, "--limit", "400", "--json"], SB_CWD),
    )
    return (data.entries ?? []).map((entry) => ({
      id: typeof entry.id === "string" ? entry.id : undefined,
      kind: typeof entry.kind === "string" ? entry.kind : undefined,
      summary: typeof (entry.semantic as { summary?: unknown } | null)?.summary === "string" ? (entry.semantic as { summary: string }).summary.slice(0, 2000) : typeof (entry.result as { summary?: unknown } | null)?.summary === "string" ? (entry.result as { summary: string }).summary.slice(0, 2000) : null,
      unreadable: Boolean(entry.unreadable),
      issueRef: String(entry.issueRef ?? ""),
      participantId: typeof entry.participantId === "string" ? entry.participantId : null,
      activationId: typeof entry.activationId === "string" ? entry.activationId : null,
      createdAt: Number(entry.createdAt ?? 0),
    }))
  })
}

export interface IssueClaim {
  holder: string
  activationId: string | null
  expiresAt: number | null
  releasedAt: number | null
}

export interface IssueInfo {
  title: string
  claim: IssueClaim | null
  /** The issue's primary linked PR as `sb issue show` reports it (`primaryPr`), or null when none is linked. */
  pr: IssuePr | null
}

/** One linked PR: `stateSource` is `observed` once the reconciler read it from GitHub, else `assumed`. */
export interface IssuePr {
  repository: string
  number: number
  state: string | null
  stateSource: string | null
  mergedAt: number | null
  url: string | null
}

/** One PR's live state read from GitHub (`gh pr view`), or null when `gh` cannot answer. */
export interface GhPrState {
  state: "open" | "merged" | "closed"
  draft: boolean
  url: string | null
}

/**
 * The PR's actual state from GitHub (t3code's model: what GitHub reports now, not Substrate's creation-time
 * assumption). Cached 60 s while open, TERMINAL_PR_TTL_MS once merged or closed; any failure returns null so the sidebar falls back to Substrate's own state.
 */
export function livePrState(repository: string, number: number): Promise<GhPrState | null> {
  const repo = repository.trim()
  if (!repo || !number) return Promise.resolve(null)
  // An open PR is read again after 60 s; a merged or closed one after TERMINAL_PR_TTL_MS (XTRM-1365).
  return cached<GhPrState>(`pr:${repo}#${number}`, (live) => (live.state === "open" ? 60_000 : TERMINAL_PR_TTL_MS), async () => {
    // The shared per-repository list answers most PRs with no call of their own (XTRM-1365); only a PR
    // outside its window costs a `gh pr view`.
    // A failed list read fails this read too (and takes the shared backoff) instead of doubling the calls.
    const listed = (await repoPulls(repo)).find((pull) => pull.number === number)?.live
    if (listed) return listed
    const raw = await gh(["pr", "view", String(number), "--repo", repo, "--json", "state,isDraft,url"])
    const data = JSON.parse(raw) as { state?: string; isDraft?: boolean; url?: string }
    const state: GhPrState["state"] = data.state === "MERGED" ? "merged" : data.state === "CLOSED" ? "closed" : "open"
    return { state, draft: data.isDraft === true, url: typeof data.url === "string" ? data.url : null }
  }).catch(() => null)
}

/**
 * One issue as `sb issue show --json` returns it: its title and its open claim. One call per candidate ref
 * (`sb issue list` lists only the current project's issues and no claim at all). Cached 60 s.
 */
export function issueInfo(ref: string): Promise<IssueInfo> {
  return cached(`issue:${ref}`, 60_000, async () => {
    const data = await inspectorIssueWire(ref) as unknown as Record<string, unknown>
    const claim = data.claim as Record<string, unknown> | null | undefined
    const primaryPr = data.primaryPr as Record<string, unknown> | null | undefined
    return {
      title: String(data.title ?? ""),
      pr: primaryPr
        ? {
            repository: typeof primaryPr.repository === "string" ? primaryPr.repository : "",
            number: Number(primaryPr.number ?? 0) || 0,
            state: typeof primaryPr.state === "string" ? primaryPr.state : null,
            stateSource: typeof primaryPr.stateSource === "string" ? primaryPr.stateSource : null,
            mergedAt: typeof primaryPr.mergedAt === "number" ? primaryPr.mergedAt : null,
            url: typeof primaryPr.url === "string" ? primaryPr.url : null,
          }
        : null,
      claim: claim
        ? {
            holder: String(claim.holder ?? ""),
            activationId: typeof claim.activationId === "string" ? claim.activationId : null,
            expiresAt: Number(claim.expiresAt ?? 0) || null,
            releasedAt: Number(claim.releasedAt ?? 0) || null,
          }
        : null,
    }
  })
}

/** One shared read for all references to the same PR; no shell, arbitrary URL or guessed state. */
export function referencePull(repository: string, number: number): Promise<{ state: GhPrState["state"]; draft: boolean; title: string; url: string; author: string | null; headBranch: string | null; baseBranch: string | null } | null> {
  return cached(`ref-pr:${repository}#${number}`, 60_000, async () => {
    const data = JSON.parse(await gh(["pr", "view", String(number), "--repo", repository, "--json", "state,isDraft,title,url,author,headRefName,baseRefName"])) as { state?: string; isDraft?: boolean; title?: string; url?: string; author?: { login?: string }; headRefName?: string; baseRefName?: string }
    const state = data.state === "OPEN" ? "open" : data.state === "MERGED" ? "merged" : data.state === "CLOSED" ? "closed" : null
    if (!state || typeof data.title !== "string" || typeof data.url !== "string" ||
        data.url.toLowerCase() !== `https://github.com/${repository.toLowerCase()}/pull/${number}`) return null
    return { state, draft: data.isDraft === true, title: data.title, url: data.url, author: data.author?.login ?? null, headBranch: data.headRefName ?? null, baseBranch: data.baseRefName ?? null }
  })
}

/** Only a successful board read proves absence for the subsequent Jira fallback. */
export async function referenceIssue(ref: string): Promise<PickerIssue | null> {
  const prefix = ref.slice(0, ref.indexOf("-"))
  const matches = (await projects()).filter((p) => p.prefix.toUpperCase() === prefix.toUpperCase())
  if (matches.length > 1) throw new Error("ambiguous Substrate project")
  if (!matches.length) return null
  const board = await issues(matches[0].id)
  return board.find((row) => row.ref.toUpperCase() === ref || row.locator?.toUpperCase() === ref) ?? null
}


export interface PullActivityWire { pull: unknown; reviews: unknown[]; timeline: unknown[] }

/** Bound the number of records and keep the original event clocks/actors from REST. Cached 30 s while
 * the PR is open (success; failures take the shared backoff): one load is 3+ `gh api` spawns, so
 * pollers must not repeat it, while 30 s stays under system-activity's own 60 s refresh gate so this
 * cache never extends that cadence. A merged or closed PR is kept TERMINAL_PR_TTL_MS (XTRM-1365). */
export function pullActivity(repository: string, number: number): Promise<PullActivityWire> {
  const ttl = (wire: PullActivityWire) => ((wire.pull as { state?: unknown } | null)?.state === "closed" ? TERMINAL_PR_TTL_MS : 30_000)
  return cached<PullActivityWire>(`pull-activity:${repository.toLowerCase()}#${number}`, ttl, async () => {
    const path = `repos/${repository}/pulls/${number}`
    const pull = JSON.parse(await gh(["api", path]))
    const readList = async (endpoint: string): Promise<unknown[]> => {
      const read = async (page: number) => {
        const raw = await gh(["api", "--include", "--method", "GET", endpoint, "-f", "per_page=100", "-f", `page=${page}`])
        // `gh api --include` emits the HTTP header block before the JSON body.
        const split = /^HTTP\/[^\n]+[\s\S]*?\r?\n\r?\n/.exec(raw)
        const value = JSON.parse(split ? raw.slice(split[0].length) : raw)
        if (!Array.isArray(value)) throw new Error("unexpected GitHub activity response")
        const link = split?.[0].split(/\r?\n/).find(line => /^link:/i.test(line)) ?? ""
        const lastUrl = /<([^>]+)>;\s*rel="last"/.exec(link)?.[1]
        // Never follow a returned URL. Reuse the validated endpoint and only its numeric page.
        const last = lastUrl ? Number(new URL(lastUrl).searchParams.get("page")) : 0
        return { value: value as unknown[], last: Number.isSafeInteger(last) && last > page ? last : 0 }
      }
      const first = await read(1)
      if (!first.last) return first.value
      const tail = await read(first.last).catch(() => null)
      return [...first.value, ...(tail?.value ?? [])]
    }
    // A partial response still contributes the facts it proved; later reads enrich the same ids.
    const reviews = await readList(`${path}/reviews`).catch(() => [])
    const timeline = await readList(`repos/${repository}/issues/${number}/timeline`).catch(() => [])
    return { pull, reviews, timeline }
  })
}

/** How long one repository's PR list is shared by every branch lookup (XTRM-1365). */
export const REPO_PULLS_TTL_MS = 60_000

/** One `gh api repos/<repo>/pulls` read per repository per REPO_PULLS_TTL_MS, shared by every agent's
 * branch: the most recently updated PRs, open and closed. Before XTRM-1365 each branch asked GitHub
 * on its own (`head=<owner>:<branch>`), so the call count grew with the fleet. */
type RepoPull = { number: number; branch: string; headRepo: string; live: GhPrState | null }

function repoPulls(repository: string): Promise<RepoPull[]> {
  return cached(`repo-pulls:${repository.toLowerCase()}`, REPO_PULLS_TTL_MS, async () => {
    const result = JSON.parse(await gh(["api", "--method", "GET", `repos/${repository}/pulls`, "-f", "state=all", "-f", "sort=updated", "-f", "direction=desc", "-f", "per_page=100"])) as unknown
    if (!Array.isArray(result)) throw new Error("unexpected GitHub pulls response")
    return result.flatMap(value => {
      const pull = value as { number?: unknown; state?: unknown; merged_at?: unknown; draft?: unknown; html_url?: unknown; head?: { ref?: unknown; repo?: { full_name?: unknown } | null } }
      const branch = pull.head?.ref, headRepo = pull.head?.repo?.full_name
      if (typeof pull.number !== "number" || !Number.isSafeInteger(pull.number) || pull.number <= 0) return []
      const live: GhPrState | null = pull.state === "open" || pull.state === "closed" ? {
        state: pull.state === "open" ? "open" : pull.merged_at ? "merged" : "closed",
        draft: pull.draft === true,
        url: typeof pull.html_url === "string" ? pull.html_url : null,
      } : null
      // A PR whose head repository was deleted still answers state; it can match no branch.
      return [{ number: pull.number, branch: typeof branch === "string" ? branch : "", headRepo: typeof headRepo === "string" ? headRepo.toLowerCase() : "", live }]
    })
  })
}

/** An exact branch in the verified origin, not merely a repository-wide association. Forks with
 * identical branch names cannot qualify. No transcript keyword or GitHub login is ownership.
 * Answered from the shared per-repository list, never by a call of its own. */
export async function branchPulls(repository: string, branch: string): Promise<number[]> {
  const origin = repository.toLowerCase()
  return (await repoPulls(repository)).flatMap(pull => pull.branch && pull.branch === branch && pull.headRepo === origin ? [pull.number] : []).slice(0, 20)
}

// Inspector reads are explicit, bounded and cached, never part of transcript discovery.
type ConsoleIssue = import("../../xtrm-app/src/adapters/types.ts").IssueDetail
type ConsolePull = import("../../xtrm-app/src/adapters/types.ts").PullRequestDetail
type IssueWire = import("../../xtrm-app/src/adapters/substrate/live.ts").WireIssueDetail

function inspectorIssueWire(ref: string): Promise<IssueWire> {
  return cached(`inspector:issue-wire:${ref}`, 60_000, async () =>
    unwrap<IssueWire>(await run("sb", ["issue", "show", ref, "--json"], SB_CWD)))
}

/** Same canonical Substrate link/contract mapper as the Console. */
export async function inspectorIssueLinks(ref: string) {
  const { mapIssueCore } = await import("../../xtrm-app/src/adapters/substrate/live.ts")
  const wire = await inspectorIssueWire(ref)
  const detail = mapIssueCore(wire, { projectId: null, resume: null, trace: null, journal: [] })
  return { ref, links: detail.pullRequests.map(({ repository, number, relation, title, state, stateSource, createdAt, mergedAt }) =>
    ({ repository, number, relation, title, state, stateSource, createdAt, mergedAt })) }
}

export function inspectorIssueDetail(ref: string): Promise<ConsoleIssue> {
  return cached(`inspector:issue:${ref}`, 60_000, async () => {
    const { mapIssueCore } = await import("../../xtrm-app/src/adapters/substrate/live.ts")
    type Ctx = Parameters<typeof mapIssueCore>[1]
    const sb = async <T>(args: string[]) => unwrap<T>(await run("sb", [...args, "--json"], SB_CWD))
    const [wire, resume, trace, journal] = await Promise.all([
      inspectorIssueWire(ref),
      sb<Ctx["resume"]>(["issue", "resume", ref]).catch(() => null),
      sb<Ctx["trace"]>(["provenance", "trace", ref]).catch(() => null),
      sb<Ctx["journal"]>(["journal", "show", ref, "--tail", "100"])
        .then(entries => ({ entries, error: null }))
        .catch(() => ({ entries: [], error: "Recent journal unavailable from source" })),
    ])
    return mapIssueCore(wire, { projectId: null, resume, trace, journal: journal.entries, journalError: journal.error })
  })
}

/** Inherit the Console's PR mapper and check aggregation, preserving partial-read failures. */
export function inspectorPullDetail(repository: string, number: number): Promise<ConsolePull> {
  return cached(`inspector:pr:${repository.toLowerCase()}#${number}`, 60_000, async () => {
    const [{ mapPrRow, aggregateChecks }, { mapPullDetail }] = await Promise.all([
      import("../../xtrm-app/server/github-api.ts"),
      import("../../xtrm-app/src/adapters/github/live.ts"),
    ])
    type RawPull = Parameters<typeof mapPrRow>[1]
    type Detail = Parameters<typeof mapPullDetail>[2]
    type Checks = Parameters<typeof aggregateChecks>
    const path = `repos/${repository}/pulls/${number}`
    const ghJson = async <T>(endpoint: string, page = false): Promise<T> =>
      JSON.parse(await gh(["api", "--method", "GET", endpoint, ...(page ? ["-f", "per_page=100"] : [])])) as T
    const raw = await ghJson<RawPull>(path)
    if (raw.number !== number || raw.html_url?.toLowerCase() !== `https://github.com/${repository.toLowerCase()}/pull/${number}`)
      throw new Error("unexpected PR identity")
    const row = mapPrRow(repository, raw)
    const errors: Record<string, string> = {}
    // One bounded page per section; a full page might be incomplete, so never claim a complete section.
    const readList = async <T>(key: string, endpoint: string): Promise<T[]> => {
      try {
        const rows = await ghJson<T[]>(endpoint, true)
        if (!Array.isArray(rows)) throw new Error("unexpected list")
        if (rows.length >= 100) errors[key] = "Source window may be incomplete"
        return rows
      } catch {
        errors[key] = "Source unavailable"
        return []
      }
    }
    type WithUser = { user?: { login?: string } }
    const addAuthor = <T extends WithUser>(v: T) => ({ ...v, author: v.user?.login ?? "—" })
    const sha = raw.head?.sha
    const validSha = typeof sha === "string" && /^[0-9a-f]{40,64}$/i.test(sha)
    const [comments, reviews, reviewComments, commits, files, runs, combined] = await Promise.all([
      readList<NonNullable<Detail["comments"]>[number] & WithUser>("comments", `repos/${repository}/issues/${number}/comments`),
      readList<Detail["reviews"][number] & WithUser>("reviews", `${path}/reviews`),
      readList<NonNullable<Detail["review_comments"]>[number] & WithUser>("review_comments", `${path}/comments`),
      readList<Detail["commits"][number]>("commits", `${path}/commits`),
      readList<Detail["files"][number]>("files", `${path}/files`),
      validSha ? ghJson<Checks[0]>(`repos/${repository}/commits/${sha}/check-runs`, true).catch(() => null) : Promise.resolve(null),
      validSha ? ghJson<Checks[1]>(`repos/${repository}/commits/${sha}/status`, true).catch(() => null) : Promise.resolve(null),
    ])
    const detail: Detail = {
      pr: row, comments: comments.map(addAuthor), reviews: reviews.map(addAuthor),
      review_comments: reviewComments.map(addAuthor), commits, files, errors,
    }
    // A failed required check read is unknown (not a green check).
    const checks = {
      state: runs && combined && (runs.check_runs?.length ?? 0) < 100 && (combined.statuses?.length ?? 0) < 100 ? aggregateChecks(runs, combined) : null,
      mergeable: raw.mergeable ?? null, mergeable_state: raw.mergeable_state ?? null,
    }
    return mapPullDetail(repository, row, detail, checks)
  })
}
