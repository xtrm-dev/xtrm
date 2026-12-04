import { agentInstanceKey } from "./agent-key.ts"
import type { ParentPane, SessionsPayload, ThreadPayload, ViewerAgent, ViewerSession } from "./types.ts"

export interface ThreadsHost {
  id: string
  protocol: 1
  status: "ready"
  sockets: string[]
}

interface SessionDelta {
  key: string
  session: Omit<ViewerSession, "agents">
  upsert: ViewerAgent[]
  remove: string[]
}

export interface HostDelta {
  capturedAt: number
  sessions: SessionDelta[]
  remove: string[]
  parentPanes?: Record<string, ParentPane>
  error?: string | null
}

export type StreamThread = Omit<ThreadPayload, "agents"> & { sessionKey: string; full: boolean }

export function streamSessionKey(session: Pick<ViewerSession, "host" | "tmuxServer" | "serverId" | "name">): string {
  return JSON.stringify([session.host, session.tmuxServer ?? session.serverId, session.name])
}

export function diffHostSnapshot(previous: SessionsPayload, next: SessionsPayload): HostDelta | null {
  const before = new Map(previous.sessions.map((session) => [streamSessionKey(session), session]))
  const sessions: SessionDelta[] = []
  for (const { agents, ...session } of next.sessions) {
    const key = streamSessionKey(session)
    const prior = before.get(key)
    before.delete(key)
    // A generation change (tmux restarted on the same socket) needs a full session, not a diff: the
    // pane ids were reused, so every agent this client holds is stale (XTRM-1140).
    if (prior === undefined || prior.serverId !== session.serverId || prior.generation !== session.generation) {
      sessions.push({ key, session, upsert: agents, remove: prior?.agents.map(agentInstanceKey) ?? [] })
      continue
    }

    const remaining = new Map(prior.agents.map((agent) => [agentInstanceKey(agent), agent]))
    const upsert = agents.filter((agent) => {
      const id = agentInstanceKey(agent)
      const old = remaining.get(id)
      remaining.delete(id)
      return JSON.stringify(old) !== JSON.stringify(agent)
    })
    if (upsert.length || remaining.size || prior.defaultSocket !== session.defaultSocket) {
      sessions.push({ key, session, upsert, remove: [...remaining.keys()] })
    }
  }

  const parentsChanged = JSON.stringify(previous.parentPanes ?? {}) !== JSON.stringify(next.parentPanes ?? {})
  const errorChanged = previous.error !== next.error
  if (!sessions.length && !before.size && !parentsChanged && !errorChanged) return null
  return {
    capturedAt: next.capturedAt,
    sessions,
    remove: [...before.keys()],
    ...(parentsChanged ? { parentPanes: next.parentPanes ?? {} } : {}),
    ...(errorChanged ? { error: next.error ?? null } : {}),
  }
}

export function applyHostDelta(previous: SessionsPayload, delta: HostDelta): SessionsPayload {
  const sessions = new Map(previous.sessions.map((session) => [streamSessionKey(session), session]))
  for (const key of delta.remove) sessions.delete(key)
  for (const { key, session, upsert, remove } of delta.sessions) {
    const agents = new Map(sessions.get(key)?.agents.map((agent) => [agentInstanceKey(agent), agent]))
    for (const id of remove) agents.delete(id)
    for (const agent of upsert) agents.set(agentInstanceKey(agent), agent)
    sessions.set(key, {
      ...session,
      agents: [...agents.values()].sort((a, b) => a.windowIndex - b.windowIndex || a.paneIndex - b.paneIndex),
    })
  }
  return {
    ...previous,
    capturedAt: delta.capturedAt,
    sessions: [...sessions.values()].sort((a, b) => a.name.localeCompare(b.name) || Number(b.defaultSocket !== false) - Number(a.defaultSocket !== false)),
    parentPanes: delta.parentPanes ?? previous.parentPanes,
    error: delta.error === undefined ? previous.error : delta.error ?? undefined,
  }
}
