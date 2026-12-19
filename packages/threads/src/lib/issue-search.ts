// The Issue picker's pure functions, copied from the console (design note XTRM-1078 §5.3 "Issue picker",
// item 5). Copied, not imported, the way src/components/sidebar/geometry.ts copies the console: the viewer
// cannot resolve xtrm-app's modules. A shared package is a later extraction candidate; none is made now.
// Each function names its source; keep the copies in step with it.

/** A projection row as GET /api/issues returns it (server/pickers.ts PickerIssue). */
export interface IssueRow {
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

export interface IssueProject {
  id: string
  prefix: string
  name: string
  gitRoots: string[]
}

// --- packages/xtrm-app/src/shell/search-rank.ts -------------------------------------------------

/** Issue key typed on its own: `MMD-3752`, `xtrm-690`, `XTRM-424.5.1`. */
const ISSUE_KEY = /^[a-z][a-z0-9]*-\d+(?:\.\d+)*$/i

export function issueKeyFromQuery(query: string): string | null {
  const q = query.trim()
  return ISSUE_KEY.test(q) ? q.toUpperCase() : null
}

export interface Searchable {
  label: string
  /** Identifiers such as issue keys: an exact match ranks first, a prefix match second. */
  keys?: string[]
}

/**
 * Filter, rank and cap in one pass. Every query token must appear in the label or a key.
 * Ranking: exact key, key prefix, label prefix, whole words, any match; ties keep source order.
 * Capping happens after filtering, so a large board never hides a match.
 */
export function rankSearch<T extends Searchable>(items: readonly T[], query: string, limit: number): T[] {
  const q = query.trim().toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  if (!tokens.length) return items.slice(0, limit)
  const scored: { item: T; score: number; i: number }[] = []
  items.forEach((item, i) => {
    const keys = (item.keys ?? []).map((k) => k.toLowerCase())
    const label = item.label.toLowerCase()
    const haystack = `${label} ${keys.join(" ")}`
    if (!tokens.every((t) => haystack.includes(t))) return
    const words = label.split(/[^a-z0-9]+/)
    const score = keys.includes(q)
      ? 4
      : keys.some((k) => k.startsWith(q))
        ? 3
        : label.startsWith(q)
          ? 2
          : tokens.every((t) => words.includes(t))
            ? 1
            : 0
    scored.push({ item, score, i })
  })
  scored.sort((a, b) => b.score - a.score || a.i - b.i)
  return scored.slice(0, limit).map((s) => s.item)
}

// --- packages/xtrm-app/src/app/queries.ts:255 projectForRepo -------------------------------------

/**
 * Repository → Substrate project. The note's rule (§5.3 Issue picker 1): the repo's main checkout matched
 * exactly against the bound git roots first (the viewer has real paths), then the console's rule: a git
 * root basename, then the project name, against the repository name.
 */
export function projectForRepo(projects: readonly IssueProject[] | undefined, repo: { name: string; root?: string | null }): IssueProject | null {
  if (!projects) return null
  if (repo.root) {
    const exact = projects.find((p) => p.gitRoots.includes(repo.root!))
    if (exact) return exact
  }
  const name = repo.name.toLowerCase()
  return (
    projects.find((p) => p.gitRoots.some((root) => root.split("/").pop()?.toLowerCase() === name)) ??
    projects.find((p) => p.name.toLowerCase() === name) ??
    null
  )
}

/**
 * The project of a repository's main checkout (the root GET /api/repo resolves, so a worktree or a
 * subdirectory finds its repository's project): the exact root, then the console's basename-and-name rule.
 */
export function projectForRoot(projects: readonly IssueProject[] | undefined, root: string): IssueProject | null {
  return projectForRepo(projects, { name: root.split("/").filter(Boolean).pop() ?? "", root })
}

// --- packages/xtrm-app/src/issues/issue-table.ts:46 issueStatusId --------------------------------

export type IssueStatusId = "open" | "ready" | "in_progress" | "blocked" | "deferred" | "done" | "cancelled" | "archived"

const TERMINAL = new Set(["done", "cancelled", "archived"])

export const STATUS_LABEL: Record<IssueStatusId, string> = {
  open: "Open",
  ready: "Ready",
  in_progress: "In progress",
  blocked: "Blocked",
  deferred: "Deferred",
  done: "Done",
  cancelled: "Cancelled",
  archived: "Archived",
}

/**
 * The derived status, in Substrate's order: a settled lifecycle wins, then deferred, then a live claim
 * (`in_progress`), then a blocker, then dispatchability. Anything else is still `open`.
 */
export function issueStatusId(i: Pick<IssueRow, "lifecycle" | "readiness" | "dispatchable" | "blockedBy">): IssueStatusId {
  if (TERMINAL.has(i.lifecycle)) return i.lifecycle as IssueStatusId
  if (i.lifecycle === "deferred" || i.readiness === "deferred") return "deferred"
  if (i.readiness === "claimed") return "in_progress"
  if (i.blockedBy.length > 0 || i.readiness === "blocked") return "blocked"
  if (i.dispatchable === true || i.readiness === "ready") return "ready"
  return "open"
}

// --- The picker's own list (§5.3 Issue picker 2) --------------------------------------------------

export const ISSUE_CAP = 50

/**
 * The rows the picker shows. An empty query lists the project's ready and in-progress issues (readiness
 * from the row, never reconstructed); a query ranks the whole board with rankSearch, capped after ranking.
 */
export function pickIssues(rows: readonly IssueRow[], query: string, cap: number = ISSUE_CAP): IssueRow[] {
  if (!query.trim()) {
    const open = rows.filter((row) => {
      const status = issueStatusId(row)
      return status === "ready" || status === "in_progress"
    })
    const order = (row: IssueRow) => (issueStatusId(row) === "ready" ? 0 : 1)
    return [...open].sort((a, b) => order(a) - order(b)).slice(0, cap)
  }
  return rankSearch(rows.map((row) => ({ row, label: row.title, keys: [row.ref] })), query, cap).map((m) => m.row)
}

/** The project prefix of a key: `XTRM-1078` → `XTRM`, so a key from another project gets its note. */
export function keyPrefix(ref: string): string {
  return ref.slice(0, ref.indexOf("-")).toUpperCase()
}
