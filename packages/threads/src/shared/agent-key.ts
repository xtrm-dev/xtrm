/** Stable across tmux restarts. A live cache also needs the server epoch. */
export type AgentKey = string

export function agentKey(host: string, tmuxServer: string, paneId: string): AgentKey {
  return JSON.stringify([host, tmuxServer, paneId])
}

export interface AgentInstance {
  paneId: string
  key?: AgentKey
  tmuxEpoch?: string
}

export function agentInstanceKey(agent: AgentInstance): string {
  return agent.key ? JSON.stringify([agent.key, agent.tmuxEpoch]) : agent.paneId
}

export function paneOnServer(
  server: { host?: string | null; tmuxServer?: string; tmuxEpoch?: string },
  paneId: string,
): string {
  const key = server.host && server.tmuxServer ? agentKey(server.host, server.tmuxServer, paneId) : undefined
  return agentInstanceKey({ paneId, key, tmuxEpoch: server.tmuxEpoch })
}
