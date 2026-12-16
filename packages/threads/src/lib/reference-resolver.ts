import { ISSUE, JIRA, REPO, pullTarget, type ContextReference } from "./reference-syntax.ts"
import type { IssueRow } from "./issue-search.ts"

export type ResolvedReference =
  | { kind: "issue"; issue: IssueRow }
  | { kind: "pr"; repository: string; number: number; state: "open" | "closed" | "merged"; draft: boolean; title: string; url: string; author: string | null; headBranch: string | null; baseBranch: string | null }
  | { kind: "jira"; key: string; summary: string | null; status: string | null; url: string }

type Load = () => Promise<ResolvedReference | null>
type CacheEntry = { expires: number; value: Promise<ResolvedReference | null>; resolved?: ResolvedReference | null }
const cache = new Map<string, CacheEntry>()
const LIMIT = 4
let active = 0
const waiting: Array<() => void> = []

function enqueue(load: Load): Promise<ResolvedReference | null> {
  return new Promise((resolve) => {
    const start = () => {
      active++
      load().then(resolve, () => resolve(null)).finally(() => {
        active--
        waiting.shift()?.()
      })
    }
    if (active < LIMIT) start()
    else if (waiting.length < 256) waiting.push(start)
    else resolve(null)
  })
}

function cached(key: string, load: Load): Promise<ResolvedReference | null> {
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && hit.expires > now) return hit.value
  if (cache.size >= 512) cache.delete(cache.keys().next().value!)
  const value = enqueue(load)
  const entry: CacheEntry = { expires: Infinity, value }
  cache.set(key, entry)
  void value.then((result) => { entry.resolved = result; entry.expires = Date.now() + (result ? 60_000 : 15_000) })
  return value
}
async function read(path: string, query: Record<string, string>): Promise<any> {
  const answer = await fetch(`/api/references/${path}?${new URLSearchParams(query)}`, { signal: AbortSignal.timeout(20_000) })
  if (!answer.ok) throw new Error("reference unavailable")
  return answer.json()
}
/** A cached PR can paint on first render after navigation, without a mount-effect flash. */
export function peekPullReference(reference: ContextReference, repository: string | null): Extract<ResolvedReference, { kind: "pr" }> | null {
  if (reference.kind !== "pr") return null
  const target = pullTarget(reference.ref, repository)
  if (!target) return null
  const hit = cache.get(`pr:${target.repository}#${target.number}`)
  return hit && hit.expires > Date.now() && hit.resolved?.kind === "pr" ? hit.resolved : null
}
export function resolveReference(reference: ContextReference, repository: string | null): Promise<ResolvedReference | null> {
  const ref = reference.ref
  if (reference.kind === "pr") {
    const target = pullTarget(ref, repository)
    if (!target) return Promise.resolve(null)
    const canonical = `${target.repository}#${target.number}`
    return cached(`pr:${canonical}`, async () => {
      const { pull } = await read("pr", { ref: canonical })
      return pull && ["open", "closed", "merged"].includes(pull.state) && typeof pull.title === "string" &&
        typeof pull.url === "string" && pull.url.toLowerCase() === `https://github.com/${target.repository}/pull/${target.number}`
        ? { kind: "pr", ...target, state: pull.state, draft: pull.draft === true, title: pull.title, url: pull.url, author: typeof pull.author === "string" ? pull.author : null, headBranch: typeof pull.headBranch === "string" ? pull.headBranch : null, baseBranch: typeof pull.baseBranch === "string" ? pull.baseBranch : null } : null
    })
  }
  if (reference.kind === "gh-issue" || ref.length > 100) return Promise.resolve(null)
  const key = ref.toUpperCase()
  const repo = repository && REPO.test(repository) ? repository.toLowerCase() : null
  const jira = async (): Promise<ResolvedReference | null> => {
    if (!repo || !JIRA.test(key)) return null
    const { issue } = await read("jira/issue", { repo, key })
    if (!issue || issue.key !== key || typeof issue.url !== "string") return null
    const url = new URL(issue.url)
    if (url.protocol !== "https:" || url.username || url.password) return null
    return { kind: "jira", key, summary: issue.summary ?? null, status: issue.status ?? null, url: issue.url }
  }
  if (reference.kind === "jira") return cached(`jira:${repo}:${key}`, jira)
  if (!ISSUE.test(key)) return Promise.resolve(null)
  // Bare keys resolve Substrate first. The Jira fallback is permitted only after
  // a successful absence response, never an unavailable Substrate read.
  return cached(`${reference.kind}:${repo}:${key}`, async () => {
    const { issue } = await read("substrate", { ref: key })
    if (issue && typeof issue.title === "string" && (issue.ref?.toUpperCase() === key || issue.locator?.toUpperCase() === key)) return { kind: "issue", issue }
    return reference.kind === "key" ? jira() : null
  })
}
