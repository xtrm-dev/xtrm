import type { IssueDetail, PullRequestDetail } from "../../../../xtrm-app/src/adapters/types.ts"
import type { InspectorLinks, InspectorRef } from "../../lib/inspector-overview.ts"

export type InspectorDetail = { kind: "issue"; data: IssueDetail } | { kind: "pr"; data: PullRequestDetail }
const cache = new Map<string, { at: number; promise: Promise<unknown> }>()
function read<T>(kind: string, ref: string): Promise<T> {
  const key = `${kind}:${ref.toLowerCase()}`
  const existing = cache.get(key)
  if (existing && Date.now() - existing.at < 60_000) return existing.promise as Promise<T>
  const promise = fetch(`/api/references/inspector/${kind}?ref=${encodeURIComponent(ref)}`)
    .then(async r => { if (!r.ok) throw new Error("Detail unavailable from source"); return await r.json() as T })
  const entry = { at: Date.now(), promise }
  cache.set(key, entry)
  while (cache.size > 100) { const first = cache.keys().next(); if (!first.done) cache.delete(first.value) }
  void promise.catch(() => { if (cache.get(key) === entry) cache.delete(key) })
  return promise
}
export function inspectorLinks(ref: string): Promise<InspectorLinks> { return read("links", ref) }
export async function inspectorDetail(target: InspectorRef): Promise<InspectorDetail> {
  return target.kind === "issue"
    ? { kind: "issue", data: await read<IssueDetail>("issue", target.ref) }
    : { kind: "pr", data: await read<PullRequestDetail>("pr", target.ref) }
}
