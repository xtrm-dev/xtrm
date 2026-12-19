import type { AgentStatus, ViewerAgent } from "@/shared/types"

// Relative with the extension: the node test runner loads this module without the @ alias.
import { compareChannelItems, type ChannelItem, type Turn } from "./thread.ts"
import { wakePlacement } from "./specialist-events.ts"
import { displayAgentName } from "./format.ts"
import { agentInstanceKey } from "../shared/agent-key.ts"
import { activationLive, activationStatus, orderActivations, shortActivationId, type SpecialistActivation } from "../shared/specialists.ts"

/**
 * Working presence (XTRM-1035, design: docs/design/working-presence.md §3–§4).
 *
 * The thread shows settled work only. A running turn leaves the timeline and is shown by the
 * presence line above the composer, so a turn that starts moves nothing and a turn that settles
 * is appended at its settling time. `channelTimeline` and its ordering are unchanged; this
 * module splits its output.
 */

/** A pending turn whose agent stopped without a reply: a settled-looking row at `Turn.end`. */
export interface StoppedItem {
  kind: "stopped"
  id: string
  at: number
  agentId: string
  agentName: string
  seq: number
  turn: Turn
  /** Why the turn stopped, from the agent status note (`turn interrupted`, `agent gone`). */
  note: string
  /** The turn holds only work the operator ran in the pane (`!ls`), not an agent turn. */
  local: boolean
}

export type TimelineItem = ChannelItem | StoppedItem

export type PresenceStatus = "working" | "attention" | "quiet"

export interface PresenceEntry {
  agentId: string
  agent: ViewerAgent
  /** Short display name (§3.8); the full name stays on `agent.name`. */
  name: string
  status: PresenceStatus
  note: string | null
  /** The pending request behind `attention`, read-only text. */
  detail: string | null
  /** The open turn in the loaded events, if any. */
  turn: Turn | null
  /** Start of the open turn (ms), or null when it is not in the loaded events. */
  start: number | null
}

/** Agent states that put an agent in presence. */
const PRESENT: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["working", "attention", "quiet"])

/** States in which a pending turn is live. */
const LIVE: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["working", "attention", "quiet"])

/**
 * A pending turn is an open turn by the turn state model (src/lib/turn-state.ts), which the
 * server status uses too. A `waiting` agent with a pending turn means the status and the
 * thread payload were read at different moments (the reply or the prompt is not in both yet):
 * the turn stays in presence until both agree. No timer decides it.
 */
const IN_FLIGHT: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["waiting"])

const LAUNCHER_PREFIX = /^[a-z0-9.]+-xt-(?:pi|claude|codex)-/

/** `xtrm-xt-claude-working-design` → `working-design`; other names unchanged (§3.8). */
export function shortName(name: string): string {
  const short = name.replace(LAUNCHER_PREFIX, "")
  return short || name
}

function presenceStatus(status: AgentStatus): PresenceStatus {
  return status === "attention" || status === "quiet" ? status : "working"
}

function asChannelItem(item: TimelineItem): ChannelItem {
  if (item.kind !== "stopped") return item
  // A stopped row sorts as a settled turn anchored at its own `at`.
  return { ...item, kind: "turn", turn: { ...item.turn, pending: false } }
}

export function compareTimelineItems(a: TimelineItem, b: TimelineItem): number {
  return compareChannelItems(asChannelItem(a), asChannelItem(b))
}

function treeOrder(a: PresenceEntry, b: PresenceEntry): number {
  const attention = Number(b.status === "attention") - Number(a.status === "attention")
  return (
    attention ||
    a.agent.windowIndex - b.agent.windowIndex ||
    a.agent.paneIndex - b.agent.paneIndex ||
    (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0)
  )
}

function stoppedItem(item: Extract<ChannelItem, { kind: "turn" }>, note: string, local: boolean): StoppedItem {
  const { turn } = item
  return {
    kind: "stopped",
    id: `stopped:${turn.id}`,
    at: turn.end > 0 ? turn.end : turn.start,
    agentId: item.agentId,
    agentName: item.agentName,
    seq: item.seq,
    turn,
    note,
    local,
  }
}

/**
 * Splits a Channel timeline into the settled thread and the presence set.
 *
 * - A pending (open) turn of a live agent (working, attention, quiet), or of a waiting agent
 *   whose status and thread were read at different moments, leaves the timeline and becomes
 *   that agent's presence entry.
 * - A pending turn of an agent that is idle, failed, unknown or gone is a `stopped` row
 *   anchored at `Turn.end`, re-sorted with the timeline comparator.
 * - A closed `local` turn (pane-only work: `!ls`, `/compact`) is a `local` stopped row; one
 *   with no step (`/model`) adds no row, its operator row shows it. A turn closed without a
 *   reply (`stopped`: interrupted) is a stopped row. Both are closed, so they never vanish.
 * - A present agent (working, attention, quiet) with no pending turn in the loaded events gets
 *   an entry with no turn ("Working…").
 * - Entries: attention first, then tree order (window, pane).
 *
 * `agents` is the scope's agent list, so presence follows the scope (session, window, pane).
 */
export function splitPresence(
  items: ChannelItem[],
  agents: ViewerAgent[],
): { timeline: TimelineItem[]; presence: PresenceEntry[] } {
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  const open = new Map<string, Turn>()
  let timeline: TimelineItem[] = []
  let resort = false

  for (const item of items) {
    if (item.kind !== "turn") {
      timeline.push(item)
      continue
    }
    const turn = item.turn
    if (turn.local) {
      if (turn.activity.length) timeline.push(stoppedItem(item, "ran in the pane", true))
      continue
    }
    if (turn.stopped) {
      timeline.push(stoppedItem(item, turn.stopped, false))
      continue
    }
    if (!turn.pending) {
      timeline.push(item)
      continue
    }
    const agent = byId.get(item.agentId)
    if (agent && (LIVE.has(agent.status) || IN_FLIGHT.has(agent.status))) {
      const known = open.get(agent.id)
      if (!known || known.start <= turn.start) open.set(agent.id, turn)
      continue
    }
    timeline.push(stoppedItem(item, agent ? (agent.statusNote ?? agent.status) : "agent gone", false))
    resort = true
  }
  if (resort) {
    timeline.sort(compareTimelineItems)
    // Re-anchoring a stopped row sorts the whole timeline; restore the waking rows that the
    // specialist timeline had lifted above the turns they woke.
    timeline = wakePlacement(timeline)
  }

  const presence: PresenceEntry[] = []
  for (const agent of agents) {
    const turn = open.get(agent.id) ?? null
    if (!turn && !PRESENT.has(agent.status)) continue
    presence.push({
      agentId: agent.id,
      agent,
      name: shortName(agent.name),
      status: presenceStatus(agent.status),
      note: agent.statusNote,
      detail: agent.statusDetail ?? null,
      turn,
      start: turn && turn.start > 0 ? turn.start : null,
    })
  }
  presence.sort(treeOrder)
  return { timeline, presence }
}

/** The newest step of a running turn, `Read src/lib/thread.ts`, or null. */
export function currentStep(turn: Turn | null): string | null {
  const item = turn?.activity.at(-1)
  if (!item) return null
  return item.summary ? `${item.label} ${item.summary}` : item.label
}

function list(names: string[]): string {
  if (names.length <= 1) return names.join("")
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

export interface PresenceLineText {
  /** Desktop words after the marks (§3.2). Empty at N=0. */
  text: string
  /** Mobile words (§3.2, 390). */
  short: string
  /** The current step, N=1 only. */
  step: string | null
  /** The start whose elapsed time the line shows (N=1, and the longest at N=2), or null. */
  since: number | null
}

/** The collapsed line's words by count (§3.2). Pure; the elapsed time ticks in the view. */
export function presenceLine(entries: PresenceEntry[]): PresenceLineText {
  const n = entries.length
  if (!n) return { text: "", short: "", step: null, since: null }
  const asking = entries.filter((entry) => entry.status === "attention")
  if (asking.length) {
    const rest = n - asking.length
    const who = asking.length === 1 ? `${asking[0].name} needs you` : `${asking[0].name} and ${asking.length - 1} more need you`
    const others = rest ? ` · ${rest} ${rest === 1 ? "other" : "others"} working` : ""
    return {
      text: `${who}${others}`,
      short: `${asking[0].name} needs you${n > 1 ? ` · +${n - 1}` : ""}`,
      step: null,
      since: null,
    }
  }
  if (n === 1) {
    const [only] = entries
    const state = only.status === "quiet" ? "is quiet" : "is working"
    const step = only.status === "quiet" ? only.note : currentStep(only.turn)
    return {
      text: `${only.name} ${state}`,
      short: only.name,
      step,
      since: only.status === "quiet" ? null : only.start,
    }
  }
  const starts = entries.map((entry) => entry.start).filter((start): start is number => start !== null)
  return {
    text: n <= 3 ? `${list(entries.map((entry) => entry.name))} are working` : `${n} agents are working`,
    short: `${n} working`,
    step: null,
    since: n === 2 && starts.length ? Math.min(...starts) : null,
  }
}

/**
 * Words for the polite live region: only membership changes are announced (§3.9), never the
 * ticking time. Returns null when nothing should be announced.
 */
export function presenceAnnouncement(previous: PresenceEntry[], next: PresenceEntry[]): string | null {
  const before = new Map(previous.map((entry) => [entry.agentId, entry]))
  const after = new Map(next.map((entry) => [entry.agentId, entry]))
  const words: string[] = []
  for (const entry of next) {
    const old = before.get(entry.agentId)
    if (!old) words.push(entry.status === "attention" ? `${entry.name} needs you` : `${entry.name} started`)
    else if (entry.status === "attention" && old.status !== "attention") words.push(`${entry.name} needs you`)
  }
  for (const entry of previous) if (!after.has(entry.agentId)) words.push(`${entry.name} finished`)
  return words.length ? words.join(", ") : null
}


/** An activation is owned by a dispatcher, not a second pane or a synthetic agent. */
export interface SpecialistPresenceEntry {
  key: string
  dispatcher: ViewerAgent
  activation: SpecialistActivation
  dispatcherLabel: string
  name: string
  status: PresenceStatus
  note: string
  start: number | null
}

export function specialistPresence(agents: ViewerAgent[], now = Date.now()): SpecialistPresenceEntry[] {
  const result = new Map<string, SpecialistPresenceEntry>()
  // Same relation as the sidebar: the live pane's specialists array. Keep the parent
  // instance and full activation ID in the key; equal short slugs are not identities.
  for (const dispatcher of agents) {
    for (const activation of orderActivations(dispatcher.specialists ?? [])) {
      // A specialist appears above the composer only while it is producing activity: live
      // phase, a real activity timestamp, and the working status. Waiting, blocked/attention,
      // quiet/idle, and terminal phases produce no presence row.
      if (!activationLive(activation.phase)) continue
      const state = activationStatus(activation, now)
      if (!activation.lastActivityAt || state.status !== "working") continue
      const key = JSON.stringify(["specialist", agentInstanceKey(dispatcher), activation.id])
      const dispatcherLabel = displayAgentName(dispatcher.name, dispatcher.repo, dispatcher.provider)
      const status = presenceStatus(state.status)
      result.set(key, {
        key, dispatcher, activation, dispatcherLabel,
        name: `${dispatcherLabel} › ${activation.specialist} ${shortActivationId(activation.id)}`,
        status,
        note: state.note || activation.phase.replace(/_/g, " "),
        start: activation.dispatchedAt > 0 ? activation.dispatchedAt : null,
      })
    }
  }
  return [...result.values()].sort((a, b) => Number(b.status === "attention") - Number(a.status === "attention"))
}
