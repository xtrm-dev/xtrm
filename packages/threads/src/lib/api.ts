import type { PermissionAction } from "@/lib/permission"
import type {
  ActivationPayload,
  ChainRunPayload,
  ChainRunsPayload,
  ChainStepPayload,
  SessionsPayload,
  ThreadMeta,
  ThreadPayload,
  ViewerEvent,
} from "@/shared/types"

/**
 * A refusal or failure the route answered. `finish` carries the hand command the Retry close refusals add
 * beside their message (XTRM-1179), so the dialog can offer it with Copy instead of losing it.
 */
export class RequestError extends Error {
  readonly status: number
  readonly finish: string | null
  /** The route's refusal token (`bad_request`, `unsupported_version`, `not_found`, …) when it sent one. */
  readonly code: string | null

  constructor(message: string, status: number, finish: string | null, code: string | null = null) {
    super(message)
    this.name = "RequestError"
    this.status = status
    this.finish = finish
    this.code = code
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } })
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`
    let finish: string | null = null
    let code: string | null = null
    try {
      const body: unknown = await response.json()
      if (typeof body === "object" && body !== null) {
        if ("error" in body && typeof body.error === "string") message = body.error
        if ("finish" in body && typeof body.finish === "string") finish = body.finish
        if ("code" in body && typeof body.code === "string") code = body.code
      }
    } catch {
      // keep the status line
    }
    throw new RequestError(message, response.status, finish, code)
  }
  return (await response.json()) as T
}

export function fetchSessions(): Promise<SessionsPayload> {
  return request<SessionsPayload>("/api/sessions")
}

/**
 * Where a pane lives, as the activation route needs it (XTRM-1140).
 *
 * `generation` is a required key on purpose: a caller that forgets it would still compile against
 * an optional field and then send a request the server cannot refuse after a tmux restart, so the
 * field is spelled out and the omission is a type error instead of a silent downgrade.
 */
export interface ActivationLocation extends Pick<ThreadMeta, "session" | "host" | "tmuxServer" | "serverId"> {
  generation: string | undefined
}

export function fetchActivation(paneId: string, activationId: string, location?: ActivationLocation): Promise<ActivationPayload> {
  const query = new URLSearchParams({ p: paneId, id: activationId })
  if (location) {
    query.set("session", location.session)
    if (location.host !== undefined) query.set("h", location.host)
    if (location.tmuxServer !== undefined) query.set("t", location.tmuxServer)
    // Never stand in for a generation with the socket: the socket survives a restart, the
    // generation does not, and the server compares the value it sent against the live one.
    if (location.generation !== undefined) query.set("generation", location.generation)
  }
  return request<ActivationPayload>(`/api/activation?${query}`)
}

export type ActivationAction = "stop" | "resume" | "retry" | "reply"

/**
 * One operator action against the activation's host (XTRM-1062 §9.1).
 *
 * The route answers 404 when the activation is not on the pane, 409 when the host refuses the
 * transition ("not running", "no pending ask") and 502 when the host is unreachable; `RequestError`
 * carries that status so the view can word the refusal honestly.
 */
/**
 * A refusal is a thrown `RequestError` (404/409/502/400 with the host's code in `code`). A 202 means
 * the request reached the host and no answer came back: the mutation may still apply, so the view
 * reports an unknown outcome and re-reads instead of reporting a failure (SPECIALISTS-4537).
 */
export type ActivationActionResult =
  | { ok: true; action: ActivationAction; activationId: string; data: unknown }
  | { ok: false; outcome: "unknown"; action: ActivationAction; activationId: string; error: { code: string; message: string } | null }

export function activationAction(
  paneId: string,
  activationId: string,
  action: ActivationAction,
  extra: { reason?: string; prompt?: string; modelOverride?: string; messageId?: string; body?: string } = {},
): Promise<ActivationActionResult> {
  return request<ActivationActionResult>(`/api/activation/action`, {
    method: "POST",
    body: JSON.stringify({ paneId, activationId, action, ...extra }),
  })
}

export function fetchMeta(session: string): Promise<ThreadMeta> {
  return request<ThreadMeta>(`/api/thread?session=${encodeURIComponent(session)}&meta=1`)
}

export interface ThreadRequest {
  scope: "branch" | "all"
  host?: string | null
  tmuxServer?: string | null
  limit?: number
  before?: number | string | null
  since?: number | null
  revision?: string | null
  /** The pane (%N) or window (@N, or an index) the thread is cut to; none means the whole session. */
  pane?: string | null
  window?: string | null
  signal?: AbortSignal
}

// One thread request at a time, across sessions and views. A slow poll delays the next one
// instead of stacking a second request on an overloaded server.
let threadQueue: Promise<unknown> = Promise.resolve()

export function fetchThread(session: string, options: ThreadRequest | "branch" | "all"): Promise<ThreadPayload> {
  const requestOptions: ThreadRequest =
    typeof options === "string" ? { scope: options } : options
  const params = new URLSearchParams({
    session,
    scope: requestOptions.scope,
  })
  if (requestOptions.host != null) params.set("h", requestOptions.host)
  if (requestOptions.tmuxServer != null) params.set("t", requestOptions.tmuxServer)
  if (requestOptions.limit != null) params.set("limit", String(requestOptions.limit))
  if (requestOptions.before != null) params.set("before", String(requestOptions.before))
  if (requestOptions.since != null) params.set("since", String(requestOptions.since))
  if (requestOptions.revision) params.set("revision", requestOptions.revision)
  if (requestOptions.pane) params.set("p", requestOptions.pane)
  else if (requestOptions.window) params.set("w", requestOptions.window)
  const signal = requestOptions.signal
  const run = threadQueue.then(
    () => {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError")
      return request<ThreadPayload>(`/api/thread?${params.toString()}`, { signal })
    },
    () => {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError")
      return request<ThreadPayload>(`/api/thread?${params.toString()}`, { signal })
    },
  )
  threadQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

const detailCache = new Map<string, Promise<ViewerEvent>>()

export function fetchEvent(
  session: string,
  paneId: string,
  seq: number,
  chunkEnd?: number,
  // Same rule as ActivationLocation: the generation key is required, so a detail request cannot
  // quietly lose the epoch its cache key already carries.
  identity?: { host?: string; tmuxServer?: string; serverId: string; generation: string | undefined },
): Promise<ViewerEvent> {
  const key = `${JSON.stringify(session)}:${JSON.stringify([identity?.host, identity?.tmuxServer, identity?.serverId, identity?.generation, paneId, seq, chunkEnd])}`
  const cached = detailCache.get(key)
  if (cached) return cached
  const query = new URLSearchParams({ session, paneId, seq: String(seq) })
  if (chunkEnd !== undefined) query.set("chunkEnd", String(chunkEnd))
  if (identity?.host !== undefined) query.set("h", identity.host)
  if (identity?.tmuxServer !== undefined) query.set("t", identity.tmuxServer)
  if (identity?.generation !== undefined) query.set("generation", identity.generation)
  const pending = request<ViewerEvent>(`/api/event?${query}`)
  detailCache.set(key, pending)
  pending.catch(() => {
    if (detailCache.get(key) === pending) detailCache.delete(key)
  })
  return pending
}

export function invalidateDetails(session: string): void {
  const prefix = `${JSON.stringify(session)}:`
  for (const key of detailCache.keys()) {
    if (key.startsWith(prefix)) detailCache.delete(key)
  }
}

interface ExpectedPane {
  generation?: string
  panePid: number
}

export async function sendPrompt(paneId: string, text: string, expected?: ExpectedPane): Promise<void> {
  await request<{ ok: boolean }>("/api/send", {
    method: "POST",
    body: JSON.stringify({ paneId, text, ...expected }),
  })
}

/**
 * Stop one agent: the server sends a single Escape to that pane (XTRM-1088). The turn state in the
 * thread reports the result; the viewer never fakes an abort.
 */
export async function stopAgent(paneId: string, expected?: ExpectedPane): Promise<void> {
  await request<{ ok: boolean }>("/api/stop", {
    method: "POST",
    body: JSON.stringify({ paneId, ...expected }),
  })
}

/**
 * Answer the permission prompt open on one agent's pane (XTRM-1192). The server re-reads the pane and
 * refuses when the prompt has closed, so a click never types into a running agent's prompt field.
 */
export async function answerPermission(
  paneId: string,
  action: PermissionAction,
  requestId: string,
  expected: { generation: string; panePid: number },
): Promise<{ ok: boolean; cleared: boolean }> {
  return request<{ ok: boolean; cleared: boolean }>("/api/attention/answer", {
    method: "POST",
    body: JSON.stringify({ paneId, action, requestId, ...expected }),
  })
}

// --- The new-thread draft (XTRM-1163; design note XTRM-1078 §6) ---------------------------------------

export interface TopologyPayload {
  windows: { session: string; index: number; name: string; id: string; panes: number }[]
  roles: { name: string; description: string; category: string; model: string | null }[]
  repos: string[]
  errors: string[]
}

export function fetchTopology(): Promise<TopologyPayload> {
  return request<TopologyPayload>("/api/topology")
}

/** The main checkout of the repository a path belongs to; rejects when the path is not in a git repo. */
export function fetchRepo(path: string): Promise<{ root: string }> {
  return request(`/api/repo?path=${encodeURIComponent(path)}`)
}

export function fetchProjects(): Promise<{ projects: import("@/lib/issue-search").IssueProject[] }> {
  return request("/api/projects")
}

export function fetchIssues(project: string): Promise<{ issues: import("@/lib/issue-search").IssueRow[] }> {
  return request(`/api/issues?project=${encodeURIComponent(project)}`)
}

export function fetchIssue(ref: string): Promise<{ issue: import("@/lib/issue-search").IssueRow }> {
  return request(`/api/issues?ref=${encodeURIComponent(ref)}`)
}

/** The route's answer: the outcome (server/launch.ts LaunchOutcome) plus the argv it ran. */
export interface LaunchAnswer {
  status: "ok" | "failed"
  reason_code: string | null
  summary: string
  session: string | null
  paneId: string | null
  worktree: string | null
  branch: string | null
  exit: number | null
  argv: string[]
}

/** POST /api/move (XTRM-1166): a pane or window move; the answer carries the undo body. */
export function moveThread(body: import("@/shared/move").MoveRequest): Promise<import("@/shared/move").MoveAnswer> {
  return request<import("@/shared/move").MoveAnswer>("/api/move", { method: "POST", body: JSON.stringify(body) })
}

export function launchThread(body: import("@/shared/launch").LaunchRequest): Promise<LaunchAnswer> {
  return request<LaunchAnswer>("/api/launch", { method: "POST", body: JSON.stringify(body) })
}

// --- Close a thread (XTRM-1172; design note XTRM-1078 §5.4, §6) -----------------------------------------

/** The pane's worktree as git reads it now, plus the agent's state; or the tree a stopped close kept. */
export function fetchWorktreeStatus(paneId: string): Promise<import("@/shared/worktree").WorktreeStatusAnswer> {
  return request(`/api/worktree-status?paneId=${encodeURIComponent(paneId)}`)
}

/** Commit and push, Discard or Close. A refusal from release is an answer (status "refused"), not an error. */
export function worktreeAction(body: import("@/shared/worktree").WorktreeActionRequest): Promise<import("@/shared/worktree").WorktreeActionAnswer> {
  return request("/api/worktree-action", { method: "POST", body: JSON.stringify(body) })
}

// --- Chain runs (XTRM-1289, ADR-010 §4) ----------------------------------------------------------

/**
 * Every chain run the server can read, from the durable store. A run is not a pane, so this is
 * its own read: the record is `<state-dir>/chains.sqlite`, and one run's address is
 * `stateDir` + `chainRunId`.
 */
export function fetchChainRuns(): Promise<ChainRunsPayload> {
  return request<ChainRunsPayload>("/api/chain/runs")
}

/** One run: its summary and its chain facts, verbatim, oldest first. */
export function fetchChainRun(stateDir: string, chainRunId: string): Promise<ChainRunPayload> {
  const query = new URLSearchParams({ stateDir, run: chainRunId })
  return request<ChainRunPayload>(`/api/chain/run?${query}`)
}

/** One step's drill-down: the attempt's own Pi transcript, normalized like every other thread. */
export function fetchChainStep(stateDir: string, chainRunId: string, step: string): Promise<ChainStepPayload> {
  const query = new URLSearchParams({ stateDir, run: chainRunId, step })
  return request<ChainStepPayload>(`/api/chain/step?${query}`)
}
