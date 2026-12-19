import { compareChannelItems, type ChannelItem } from "./thread.ts"
import type { ViewerAgent, ViewerEvent } from "../shared/types.ts"
import type { SpecialistEventRow } from "../shared/specialist-events.ts"

/** Scope is the caller's already-filtered set of agents and loaded branch. Each fact joins once,
 * using its authoritative event time; facts before that pane's loaded history stay out until
 * earlier transcript pages are loaded. This also avoids old PR history on a reused branch. */
export function externalSystemTimeline(items: readonly ChannelItem[], agents: readonly ViewerAgent[], events: readonly ViewerEvent[], specialists: readonly SpecialistEventRow[] = []): ChannelItem[] {
  const earliest = new Map<string, number>()
  function bound(agent: string, time: number) {
    if (Number.isFinite(time) && time > 0) earliest.set(agent, Math.min(earliest.get(agent) ?? Infinity, time))
  }
  for (const event of events) if (event.onBranch) bound(event.agentId, event.at)
  for (const row of specialists) bound(row.paneId, row.at)
  const facts = new Map<string, ChannelItem>()
  for (const agent of [...agents].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    const from = earliest.get(agent.id) ?? earliest.get(agent.paneId)
    if (from === undefined) continue
    for (const system of agent.systemEvents ?? []) {
      if (!Number.isFinite(system.at) || system.at < from || facts.has(system.id)) continue
      facts.set(system.id, { kind: "system", id: `system:${system.id}`, at: system.at, agentId: agent.id, agentName: agent.name, seq: 0, system })
    }
  }
  // Only a standalone local compaction is an operational event. An in-turn compaction
  // remains in its work run; mixed local activities keep their current grouping.
  const transcript = items.flatMap((item): ChannelItem[] => {
    if (item.kind !== "turn" || !item.turn.local || !item.turn.activity.length || item.turn.activity.some(activity => activity.kind !== "compaction")) return [item]
    return item.turn.activity.map(activity => ({ kind: "system", id: `system:runtime:${activity.event.id}`, at: activity.at, agentId: item.agentId, agentName: item.agentName, seq: activity.event.seq,
      system: { id: `runtime:${activity.event.id}`, kind: "runtime.compaction", source: "runtime", at: activity.at, actor: item.agentName, ref: item.agentName, detail: activity.summary, secondary: true } }))
  })
  return [...transcript, ...facts.values()].sort(compareChannelItems)
}
