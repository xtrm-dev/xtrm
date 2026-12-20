import type { IssueNow, ViewerAgent } from "../shared/types.ts"
import type { SystemEvent } from "../shared/system-events.ts"
import { activationLive, activationBlocked, type SpecialistActivation } from "../shared/specialists.ts"
import type { ChannelItem } from "./thread.ts"

export type InspectorRef = { kind: "issue" | "pr"; ref: string }
export interface InspectorPull {
  ref: string
  title: string | null
  state: "open" | "closed" | "merged" | "draft" | null
  verified: boolean
  at: number
  review: SystemEvent | null
  issueRefs: string[]
}
export interface InspectorIssue {
  ref: string
  title: string | null
  association: "claim" | "journal" | "assignment"
  owners: string[]
  at: number
  pulls: InspectorPull[]
}
export interface InspectorSpecialist {
  agent: ViewerAgent
  activation: SpecialistActivation
}
export interface InspectorLinks {
  ref: string
  links: { repository: string; number: number; relation: string; title: string | null; state: string | null; stateSource: string | null; createdAt: number; mergedAt: number | null }[]
}
export interface InspectorOverview {
  issues: InspectorIssue[]
  pulls: InspectorPull[]
  specialists: InspectorSpecialist[]
  events: SystemEvent[]
}

export interface InspectorSummary {
  issues: number
  pulls: { total: number; open: number; draft: number; merged: number; closed: number; unknown: number }
  specialists: number
  events: number
}

/**
 * Summarize a PR list for display (XTRM-1362): the newest open-or-draft PR and the newest
 * finished PR (merged preferred, else newest closed) stay featured; everything else is
 * history the UI collapses under a chevron. Unknown-state PRs count as history.
 */
export interface PullGroups<T> {
  active?: T
  finished?: T
  earlier: T[]
}

export function groupPulls<T extends { state: InspectorPull["state"]; at: number }>(pulls: readonly T[]): PullGroups<T> {
  const sorted = [...pulls].sort((a, b) => b.at - a.at)
  const active = sorted.find((pull) => pull.state === "open" || pull.state === "draft")
  const finished = sorted.find((pull) => pull.state === "merged") ?? sorted.find((pull) => pull.state === "closed")
  const featured = new Set<T>([active, finished].filter((pull): pull is T => pull !== undefined))
  return { active, finished, earlier: sorted.filter((pull) => !featured.has(pull)) }
}

/** Collapsed-trigger counts; PRs under an issue and standalone PR rows count once. */
export function inspectorSummary(overview: InspectorOverview): InspectorSummary {
  const pulls = new Map<string, InspectorPull["state"]>()
  for (const pull of [...overview.issues.flatMap(issue => issue.pulls), ...overview.pulls]) pulls.set(pull.ref.toLowerCase(), pull.state)
  const states = { total: pulls.size, open: 0, draft: 0, merged: 0, closed: 0, unknown: 0 }
  for (const state of pulls.values()) {
    if (state === "open" || state === "draft" || state === "merged" || state === "closed") states[state]++
    else states.unknown++
  }
  return { issues: overview.issues.length, pulls: states, specialists: overview.specialists.length, events: overview.events.length }
}

const ISSUE = /^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/
const PR = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*#[1-9]\d*$/
const rank = { claim: 2, journal: 1, assignment: 0 }
const latest = <T extends { at: number; ref: string }>(a: T, b: T) => b.at - a.at || a.ref.localeCompare(b.ref)
function validPr(ref: string) { return PR.test(ref) && Number.isSafeInteger(Number(ref.split("#").at(-1))) }
function status(kind: SystemEvent["kind"]): InspectorPull["state"] {
  switch (kind) {
    case "pr.opened": case "pr.reopened": case "pr.ready": return "open"
    case "pr.closed": return "closed"
    case "pr.merged": return "merged"
    case "pr.draft": return "draft"
    default: return null
  }
}

/** Inputs are already scoped to a host/socket/thread. No transcript-prose reference extraction. */
export function inspectorOverview(agents: readonly ViewerAgent[], timeline: readonly ChannelItem[], links: readonly InspectorLinks[] = []): InspectorOverview {
  const issues = new Map<string, InspectorIssue>()
  const pulls = new Map<string, InspectorPull>()
  const specialists: InspectorSpecialist[] = []
  function pr(ref: string): InspectorPull | undefined {
    if (!validPr(ref)) return undefined
    const key = ref.toLowerCase()
    let item = pulls.get(key)
    if (!item) {
      item = { ref, title: null, state: null, verified: false, at: 0, review: null, issueRefs: [] }
      pulls.set(key, item)
    }
    return item
  }
  function issue(now: IssueNow | null | undefined, assigned: string | null | undefined, owner: string) {
    const ref = (now?.ref || assigned || "").toUpperCase()
    if (!ISSUE.test(ref)) return
    const association = now?.state ?? "assignment"
    let item = issues.get(ref)
    if (!item) {
      item = { ref, title: now?.title || null, association, owners: [], at: 0, pulls: [] }
      issues.set(ref, item)
    }
    if (rank[association] > rank[item.association]) item.association = association
    if (!item.title && now?.title) item.title = now.title
    if (!item.owners.includes(owner)) item.owners.push(owner)
    if (now?.pr) {
      const p = pr(`${now.pr.repository}#${now.pr.number}`)
      if (p) {
        if (!p.issueRefs.includes(ref)) p.issueRefs.push(ref)
        if (!p.verified || now.pr.verified) {
          p.state = now.pr.state === "open" && now.pr.draft ? "draft" : now.pr.state
          p.verified = now.pr.verified
        }
      }
    }
  }
  for (const agent of agents) {
    issue(agent.issueNow, agent.issue, agent.name)
    for (const activation of agent.specialists ?? []) {
      specialists.push({ agent, activation })
      if (activationLive(activation.phase) || activationBlocked(activation.phase))
        issue(activation.issueNow, activation.work, activation.specialist)
    }
  }
  for (const group of links) {
    const parent = issues.get(group.ref.toUpperCase())
    if (!parent) continue
    for (const link of group.links) {
      // Only a stored relationship is a link. Inferred branch/title/prose matches aren't added here.
      if (link.relation !== "created_from" && link.relation !== "mentioned") continue
      const p = pr(`${link.repository}#${link.number}`)
      if (!p) continue
      if (!p.issueRefs.includes(parent.ref)) p.issueRefs.push(parent.ref)
      p.title ??= link.title
      if (!p.state && (link.state === "open" || link.state === "closed" || link.state === "merged" || link.state === "draft")) {
        p.state = link.state
        p.verified = link.stateSource === "observed"
      }
      p.at = Math.max(p.at, link.createdAt || 0, link.mergedAt || 0)
    }
  }
  const events = new Map<string, SystemEvent>()
  for (const item of timeline) {
    if (item.kind !== "system") continue
    const event = item.system
    if (!events.has(event.id)) events.set(event.id, event)
  }
  const sortedEvents = [...events.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  for (const event of sortedEvents) {
    if (event.source === "substrate") {
      const i = issues.get(event.ref.toUpperCase())
      if (i) i.at = Math.max(i.at, event.at)
    }
    if (event.source !== "github") continue
    const p = pr(event.ref)
    if (!p) continue
    p.title = event.title ?? p.title
    p.at = Math.max(p.at, event.at)
    const s = status(event.kind)
    // A live verified primary snapshot wins over historical lifecycle facts.
    if (s && !p.verified) p.state = s
    // Previous-head review is not the current review verdict.
    if (event.kind.startsWith("review.") && !event.previousHead) p.review = event
  }
  const rows = [...issues.values()]
  for (const p of pulls.values()) {
    // When multiple issues link a PR, show it only once. Prefer a claim, then latest activity.
    const parents = p.issueRefs.map(ref => issues.get(ref)).filter((i): i is InspectorIssue => !!i)
    parents.sort((a, b) => rank[b.association] - rank[a.association] || latest(a, b))
    if (parents[0]) {
      parents[0].pulls.push(p)
      parents[0].at = Math.max(parents[0].at, p.at)
    }
  }
  for (const i of rows) i.pulls.sort(latest)
  rows.sort((a, b) => rank[b.association] - rank[a.association] || latest(a, b))
  specialists.sort((a, b) => {
    const urgency = (s: SpecialistActivation) => activationBlocked(s.phase) ? 2 : activationLive(s.phase) ? 1 : 0
    return urgency(b.activation) - urgency(a.activation) || b.activation.lastActivityAt - a.activation.lastActivityAt || a.activation.id.localeCompare(b.activation.id)
  })
  return { issues: rows, pulls: [...pulls.values()].filter(p => !p.issueRefs.some(ref => issues.has(ref))).sort(latest),
    specialists, events: sortedEvents.reverse() }
}
