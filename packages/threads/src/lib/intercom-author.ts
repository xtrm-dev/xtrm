import type { ViewerEvent } from "../shared/types.ts"

/** Index live authors once per snapshot. A received message can never borrow the recording pane's repo.
 * An explicit sender id wins; an exact, unique name is the only name fallback. */
export function indexIntercomAuthors<T extends { id: string; name: string }>(agents: readonly T[]) {
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  const byName = new Map<string, T | null>()
  for (const agent of agents) byName.set(agent.name, byName.has(agent.name) ? null : agent)
  return (event: Pick<ViewerEvent, "agentId" | "intercom">): T | undefined => {
    const peer = event.intercom
    if (!peer) return undefined
    if (peer.direction === "sent") return byId.get(event.agentId)
    return (peer.fromId ? byId.get(peer.fromId) : undefined) ?? byName.get(peer.from) ?? undefined
  }
}
