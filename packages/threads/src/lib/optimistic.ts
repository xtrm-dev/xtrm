import { agentInstanceKey } from "../shared/agent-key.ts"
import type { ViewerEvent } from "../shared/types.ts"

export interface OptimisticMessage {
  id: string
  paneId: string
  /**
   * The instance the prompt was sent to — host, socket and pane as `agentInstanceKey` writes them. Two
   * hosts can both hold `%0`, and a pending row must not appear in the other one's thread while it waits
   * for its echo (PR #551 review 7, design §3.1).
   */
  key: string
  agentName: string
  text: string
  at: number
  status: "sending" | "sent" | "error"
  error?: string
}

/**
 * The pending rows that belong to this scope's agents. Keyed by instance, not by pane id: `%0` on this socket
 * and `%0` on a peer's are different agents, and a prompt still waiting for its echo must stay in the thread it
 * was sent to (PR #551 review 7). Lives here, not inside the view, so the rule is exercised by a test that does
 * not restate it (review 8).
 */
export function optimisticInScope<
  Message extends { key: string },
  Agent extends { paneId: string; key?: string; tmuxEpoch?: string },
>(messages: readonly Message[], agents: readonly Agent[]): Message[] {
  const keys = new Set(agents.map((agent) => agentInstanceKey(agent)))
  return messages.filter((message) => keys.has(message.key))
}

/** Compare the composer text with the prompt text pi writes to the session file. */
export function normalizePrompt(value: string): string {
  return value
    .replace(/^\s*›\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * How long an optimistic prompt can wait for its transcript row. A busy agent may hold a
 * queued prompt for minutes; the quiet window is the outer bound before a row is abandoned.
 */
export const ECHO_WINDOW_MS = 15 * 60_000

/**
 * A session user event that is the echo of an optimistic composer message. Events carry no socket, so identity
 * comes from the scope that selected them: `optimisticInScope` has already dropped a peer's rows before this
 * runs, and the pane id below is then the same instance's. A second identity check here would restate that
 * without adding a fact.
 */
export function isEchoOf(
  event: { kind: string; agentId: string; text?: string; at: number },
  message: OptimisticMessage,
): boolean {
  return (
    event.kind === "user" &&
    event.agentId === message.paneId &&
    normalizePrompt(event.text ?? "") === normalizePrompt(message.text) &&
    event.at >= message.at - 30_000 &&
    event.at <= message.at + ECHO_WINDOW_MS
  )
}

/**
 * Match each optimistic prompt to the transcript row that echoes it. A busy agent can hold the
 * prompt for minutes, so the match is by agent, text and a bounded time window, not by arrival
 * order. The echo keeps the optimistic key so React updates the row instead of remounting it.
 */
export function matchEchoes(
  events: readonly ViewerEvent[],
  messages: readonly OptimisticMessage[],
): { visible: OptimisticMessage[]; keys: Map<string, string> } {
  const keys = new Map<string, string>()
  const matched = new Set<string>()
  const visible: OptimisticMessage[] = []
  for (const message of messages) {
    const echo = events.find((event) => !matched.has(event.id) && isEchoOf(event, message))
    if (echo) {
      matched.add(echo.id)
      keys.set(echo.id, `optimistic:${message.id}`)
    } else {
      visible.push(message)
    }
  }
  return { visible, keys }
}
