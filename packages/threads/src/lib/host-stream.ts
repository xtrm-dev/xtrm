import { applyHostDelta, streamSessionKey, type HostDelta, type StreamThread, type ThreadsHost } from "../shared/host-stream.ts"
import type { SessionsPayload, ThreadPayload } from "../shared/types.ts"

export async function supportsHostStream(signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch("/api/host", { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
    if (!response.ok) return false
    const host = await response.json() as Partial<ThreadsHost>
    return host.protocol === 1 && typeof host.id === "string"
  } catch {
    return false
  }
}

interface StreamCallbacks {
  onSessions: (payload: SessionsPayload) => void
  onThread: (payload: ThreadPayload, full: boolean) => void
  onThreadFetch: () => void
  onThreadError: (message: string) => void
  onConnection: (connected: boolean) => void
}

export function reconnectDelay(attempt: number, random = Math.random()): number {
  const base = Math.min(25_000, 1000 * 2 ** Math.min(attempt, 5))
  return Math.round(base * (1 + random * 0.2))
}

/** Reconnect once per attempt and wait for a fresh snapshot before applying deltas. */
export function subscribeHost(path: string, callbacks: StreamCallbacks): () => void {
  let source: EventSource | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let watchdog: ReturnType<typeof setTimeout> | null = null
  let resume: Pick<ThreadPayload, "cursor" | "revision"> | null = null
  let pageMissing = false
  let attempt = 0
  let stopped = false

  function connect() {
    if (stopped) return
    const url = new URL(path, window.location.origin)
    if (resume && !pageMissing) {
      url.searchParams.set("since", String(resume.cursor))
      url.searchParams.set("revision", resume.revision)
    }
    const connection = new EventSource(url)
    source = connection
    let snapshot: SessionsPayload | null = null
    let connectedAt: number | null = null
    const current = () => source === connection && !stopped

    function disconnect() {
      if (!current()) return
      connection.close()
      source = null
      if (watchdog !== null) clearTimeout(watchdog)
      watchdog = null
      callbacks.onConnection(false)
      if (connectedAt !== null && Date.now() - connectedAt >= 15_000) attempt = 0
      timer = setTimeout(connect, reconnectDelay(attempt++))
    }
    function watch() {
      if (watchdog !== null) clearTimeout(watchdog)
      watchdog = setTimeout(disconnect, 40_000)
    }
    function listen<T>(type: string, receive: (payload: T) => void) {
      connection.addEventListener(type, (event: MessageEvent<string>) => {
        if (!current()) return
        watch()
        try {
          receive(JSON.parse(event.data) as T)
        } catch {
          disconnect()
        }
      })
    }

    listen<SessionsPayload>("snapshot", (payload) => {
      snapshot = payload
      connectedAt = Date.now()
      callbacks.onConnection(true)
      callbacks.onSessions(snapshot)
    })
    listen<HostDelta>("agents", (delta) => {
      if (!snapshot) return
      snapshot = applyHostDelta(snapshot, delta)
      callbacks.onSessions(snapshot)
    })
    listen<StreamThread>("thread", ({ sessionKey, full, ...frame }) => {
      if (!snapshot) return
      const session = snapshot.sessions.find((entry) => streamSessionKey(entry) === sessionKey)
      if (!session) return
      if (full) pageMissing = false
      if (!pageMissing) resume = { cursor: frame.cursor, revision: frame.revision }
      callbacks.onThread({ ...frame, agents: session.agents }, full)
    })
    listen("thread-fetch", () => {
      pageMissing = true
      callbacks.onThreadFetch()
    })
    listen<{ error: string }>("thread-unavailable", ({ error }) => {
      resume = null
      callbacks.onThreadError(error)
    })
    listen("heartbeat", () => undefined)
    connection.onerror = disconnect
    watch()
  }

  connect()
  return () => {
    stopped = true
    if (timer !== null) clearTimeout(timer)
    if (watchdog !== null) clearTimeout(watchdog)
    source?.close()
  }
}
