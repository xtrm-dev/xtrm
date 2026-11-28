// POST /api/move as pure functions plus a small step runner (XTRM-1166; design note XTRM-1078 §5.5, §6).
//
// A move is native tmux on the viewer's own server: join-pane, break-pane and move-window, every call with
// -S (the runner adds it). Nothing is confirmed, because every move has an Undo: the plan computes the undo
// body from the source as it is before the move, and the undo is itself an ordinary move request.
//
// The route re-reads tmux before every move, as /api/send does, so a stale pane or window id cannot move
// something that has since been reused. After the move it reads the pane or window again and reports where
// it really is: the operator's tmux.conf hooks can make tmux exit non-zero after a command that did run.

import type { MoveRequest, MoveTo } from "../src/shared/move.ts"

export type { MoveRequest, MoveTo }

/** One pane as `list-panes -a` reports it, with its window and session. */
export interface TmuxPane {
  paneId: string
  session: string
  sessionId: string
  windowId: string
  windowIndex: number
  windowName: string
  windowPanes: number
}

export const PANE_FORMAT = [
  "#{pane_id}",
  "#{session_name}",
  "#{session_id}",
  "#{window_id}",
  "#{window_index}",
  "#{window_name}",
  "#{window_panes}",
].join("\t")

export function parsePanes(text: string): TmuxPane[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [paneId, session, sessionId, windowId, windowIndex, windowName, windowPanes] = line.split("\t")
      return {
        paneId: paneId ?? "",
        session: session ?? "",
        sessionId: sessionId ?? "",
        windowId: windowId ?? "",
        windowIndex: Number(windowIndex),
        windowName: windowName ?? "",
        windowPanes: Number(windowPanes),
      }
    })
    .filter((p) => /^%\d+$/.test(p.paneId) && /^@\d+$/.test(p.windowId))
}

const PANE = /^%\d+$/
const WINDOW = /^@\d+$/
/**
 * A tmux session or window name. tmux itself refuses ":" and "." in a session name. A leading "=", "+", "%",
 * "@" or "$" would make a tmux target an exact-match prefix, an offset or an id ("$7" is session id 7), and a
 * leading "-" would read as a flag, so those are refused as #530 refuses them for a launch (#531 review).
 */
const SESSION = /^[^\u0000-\u001f\u007f:.=+%@$-][^\u0000-\u001f\u007f:.]{0,127}$/
const NAME = /^[^\u0000-\u001f\u007f=+%@$-][^\u0000-\u001f\u007f]{0,127}$/

const validWindowName = (value: string) => NAME.test(value)
export const sessionName = (value: unknown): value is string => typeof value === "string" && SESSION.test(value)
const windowName = (value: unknown): value is string => typeof value === "string" && NAME.test(value)

/** A move body, or why it is invalid. Only the keys of each shape are accepted. */
export function parseMove(body: unknown): MoveRequest | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "invalid body"
  const b = body as Record<string, unknown>
  const keys = Object.keys(b)
  const pane = "paneId" in b
  if (pane === "windowId" in b) return "give exactly one of paneId and windowId"
  if (!keys.every((key) => key === "to" || key === (pane ? "paneId" : "windowId"))) return "a move takes paneId or windowId, and to"
  if (pane && !(typeof b.paneId === "string" && PANE.test(b.paneId))) return "invalid pane id"
  if (!pane && !(typeof b.windowId === "string" && WINDOW.test(b.windowId))) return "invalid window id"
  const to = b.to
  if (typeof to !== "object" || to === null || Array.isArray(to)) return "to must be an object"
  const t = to as Record<string, unknown>
  const only = (allowed: string[]) => Object.keys(t).every((key) => key === "kind" || allowed.includes(key))
  let target: MoveTo
  if (t.kind === "window" && pane) {
    if (!only(["windowId"]) || !(typeof t.windowId === "string" && WINDOW.test(t.windowId))) return "to.windowId must be a tmux window id"
    target = { kind: "window", windowId: t.windowId }
  } else if (t.kind === "new-window" && pane) {
    if (!only(["session", "name"]) || !sessionName(t.session)) return "to.session must be a tmux session name"
    if (t.name !== undefined && !windowName(t.name)) return "to.name must be one line and must not start with - = + % @ or $"
    target = t.name === undefined ? { kind: "new-window", session: t.session } : { kind: "new-window", session: t.session, name: t.name }
  } else if (t.kind === "session" && !pane) {
    if (!only(["session"]) || !sessionName(t.session)) return "to.session must be a tmux session name"
    target = { kind: "session", session: t.session }
  } else if (t.kind === "new-session") {
    if (!only(["name"])) return "a new session takes a name only"
    if (t.name !== undefined && !sessionName(t.name)) return "to.name must be a tmux session name"
    target = t.name === undefined ? { kind: "new-session" } : { kind: "new-session", name: t.name }
  } else {
    return pane ? "a pane moves to a window, a new window or a new session" : "a window moves to a session or a new session"
  }
  return pane ? { paneId: b.paneId as string, to: target } : { windowId: b.windowId as string, to: target }
}

/**
 * One argument of a tmux call. A string is passed as it is. A reference is filled in by runMove from the ids
 * that this request's own new-session printed: `{ newSession: "target" }` is "$N:" and `{ newSession:
 * "placeholder" }` is "$N:@M". A typed field, so no user-supplied name can be mistaken for one (#531 review).
 */
export type MoveArg = string | { newSession: "target" | "placeholder" }

/** One tmux call, without -S (the runner adds it). `capture` names the value its stdout provides. */
export interface MoveStep {
  args: MoveArg[]
  capture?: "new-session"
}

export type MovePlan =
  | { ok: true; request: MoveRequest; steps: MoveStep[]; undo: MoveRequest; source: { session: string; windowId: string } }
  | { ok: false; code: number; reason: string }

const fail = (code: number, reason: string): MovePlan => ({ ok: false, code, reason })

function newSessionStep(name?: string): MoveStep {
  // A placeholder window holds the session open until the moved pane or window arrives; it is removed after.
  const args = ["new-session", "-d", "-P", "-F", "#{session_id}\t#{window_id}"]
  if (name) args.push("-s", name)
  args.push("sleep", "600")
  return { args, capture: "new-session" }
}
const dropPlaceholder: MoveStep = { args: ["kill-window", "-t", { newSession: "placeholder" }] }

/**
 * Validates a move against tmux as it is now and builds its steps and its undo. `agents` is the set of
 * agent pane ids from a fresh discovery: only an agent's pane is moved, as only an agent's pane is shown.
 */
export function movePlan(body: unknown, state: { panes: readonly TmuxPane[]; agents: ReadonlySet<string> }): MovePlan {
  const request = parseMove(body)
  if (typeof request === "string") return fail(400, request)
  const { panes } = state
  const sessions = new Set(panes.map((p) => p.session))
  // An existing session is targeted by its $id from this fresh read, never by its name (#531 review).
  const sessionId = (name: string) => panes.find((p) => p.session === name)?.sessionId ?? null
  const windowsIn = (session: string) => new Set(panes.filter((p) => p.session === session).map((p) => p.windowId)).size
  const to = request.to

  if ("paneId" in request) {
    const pane = panes.find((p) => p.paneId === request.paneId)
    if (!pane || !state.agents.has(request.paneId)) return fail(404, "pane is not a pi or claude agent in an open tmux session")
    const alone = pane.windowPanes <= 1
    const steps: MoveStep[] = []
    if (to.kind === "window") {
      const target = panes.find((p) => p.windowId === to.windowId)
      if (!target) return fail(409, `window ${to.windowId} is gone; choose another place`)
      if (target.windowId === pane.windowId) return fail(409, "the pane is already in that window")
      steps.push({ args: ["join-pane", "-d", "-s", pane.paneId, "-t", to.windowId] }, { args: ["select-layout", "-t", to.windowId, "tiled"] })
    } else if (to.kind === "new-window") {
      const id = sessionId(to.session)
      if (!id) return fail(409, `session ${to.session} is gone; choose another place`)
      if (alone && to.session === pane.session) return fail(409, "the pane already has a window of its own in that session")
      const args: MoveArg[] = ["break-pane", "-d", "-s", pane.paneId, "-t", `${id}:`]
      if (to.name) args.push("-n", to.name)
      steps.push({ args })
    } else {
      if (to.kind !== "new-session") return fail(400, "a pane moves to a window, a new window or a new session")
      if (to.name && sessions.has(to.name)) return fail(409, `a session named ${to.name} already exists`)
      steps.push(newSessionStep(to.name), { args: ["break-pane", "-d", "-s", pane.paneId, "-t", { newSession: "target" }] }, dropPlaceholder)
    }
    // The undo puts the pane back where it is now: into its window when that window keeps other panes; else
    // into a window of its own in its session, named as before; else, when the session ends with it, into a
    // new session of the same name.
    const undoTo: MoveTo = !alone
      ? { kind: "window", windowId: pane.windowId }
      : windowsIn(pane.session) > 1 || (to.kind === "new-window" && to.session === pane.session)
        ? { kind: "new-window", session: pane.session, ...(pane.windowName && validWindowName(pane.windowName) ? { name: pane.windowName } : {}) }
        : sessionName(pane.session)
          ? { kind: "new-session", name: pane.session }
          : { kind: "new-session" }
    return { ok: true, request, steps, undo: { paneId: pane.paneId, to: undoTo }, source: { session: pane.session, windowId: pane.windowId } }
  }

  const window = panes.find((p) => p.windowId === request.windowId)
  if (!window) return fail(409, `window ${request.windowId} is gone`)
  if (!panes.some((p) => p.windowId === request.windowId && state.agents.has(p.paneId))) return fail(404, "the window holds no pi or claude agent")
  const steps: MoveStep[] = []
  if (to.kind === "session") {
    const id = sessionId(to.session)
    if (!id) return fail(409, `session ${to.session} is gone; choose another place`)
    if (to.session === window.session) return fail(409, "the window is already in that session")
    steps.push({ args: ["move-window", "-d", "-s", window.windowId, "-t", `${id}:`] })
  } else {
    if (to.kind !== "new-session") return fail(400, "a window moves to a session or a new session")
    if (to.name && sessions.has(to.name)) return fail(409, `a session named ${to.name} already exists`)
    steps.push(newSessionStep(to.name), { args: ["move-window", "-d", "-s", window.windowId, "-t", { newSession: "target" }] }, dropPlaceholder)
  }
  const undoTo: MoveTo =
    windowsIn(window.session) > 1
      ? { kind: "session", session: window.session }
      : sessionName(window.session)
        ? { kind: "new-session", name: window.session }
        : { kind: "new-session" }
  return { ok: true, request, steps, undo: { windowId: window.windowId, to: undoTo }, source: { session: window.session, windowId: window.windowId } }
}

/** Runs one tmux call on the viewer's server (the route adds -S) and returns its stdout. */
export type TmuxRun = (args: string[]) => Promise<string>

/**
 * Runs the steps in order and stops at the first step that exits non-zero: a later step never runs on a state
 * the failed one may not have made (#531 review). A non-zero exit is recorded, not trusted: tmux.conf hooks
 * can make a command fail after it did its work (CORE-2826 saw it for split-window), so the route reads where
 * the pane or window landed and decides from that.
 *
 * When this request created a session and a step failed, the runner reads that session again and removes
 * only what is provably its own leftover: the whole session when it holds nothing but the placeholder, else
 * only the placeholder window. It never removes a session that holds the moved pane or window, and when the
 * read fails it removes nothing.
 */
export async function runMove(steps: readonly MoveStep[], run: TmuxRun): Promise<{ argv: string[][]; errors: string[] }> {
  const argv: string[][] = []
  const errors: string[] = []
  let session: string | null = null
  let placeholder: string | null = null
  let failed = false
  for (const step of steps) {
    const args: string[] = []
    for (const arg of step.args) {
      if (typeof arg === "string") args.push(arg)
      else if (session && (arg.newSession === "target" || placeholder)) args.push(arg.newSession === "target" ? `${session}:` : `${session}:${placeholder}`)
      else {
        args.length = 0
        break
      }
    }
    if (!args.length) {
      errors.push(`skipped ${String(step.args[0])}: the new session's ids are unknown`)
      failed = true
      break
    }
    argv.push(args)
    try {
      const out = await run(args)
      if (step.capture === "new-session") {
        const [id, window] = out.trim().split("\t")
        if (id && /^\$\d+$/.test(id)) session = id
        if (window && /^@\d+$/.test(window)) placeholder = window
      }
    } catch (error) {
      errors.push(`${args[0]}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`)
      failed = true
      break
    }
  }
  if (failed && session) {
    let inSession: TmuxPane[]
    try {
      inSession = parsePanes(await run(["list-panes", "-a", "-F", PANE_FORMAT])).filter((p) => p.sessionId === session)
    } catch (error) {
      errors.push(`left ${session} as it is: it could not be read again (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`)
      return { argv, errors }
    }
    const moved = inSession.filter((p) => p.windowId !== placeholder)
    const cleanup =
      inSession.length && !moved.length
        ? ["kill-session", "-t", session]
        : moved.length && placeholder && inSession.some((p) => p.windowId === placeholder)
          ? ["kill-window", "-t", `${session}:${placeholder}`]
          : null
    if (cleanup) {
      argv.push(cleanup)
      await run(cleanup).catch((error: unknown) => errors.push(`${cleanup[0]}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`))
    }
  }
  return { argv, errors }
}

/** The audit form of the steps: one flat argv with ";" between tmux calls. */
export function auditMoveArgv(argv: readonly string[][]): string[] {
  return argv.flatMap((args, i) => (i ? [";", "tmux", ...args] : ["tmux", ...args]))
}

/**
 * Whether the pane or window ended up where the request sent it, from a fresh read after the move.
 */
export function landed(request: MoveRequest, after: TmuxPane | undefined, before: { session: string; windowId: string }): boolean {
  if (!after) return false
  const to = request.to
  if (to.kind === "window") return after.windowId === to.windowId
  // break-pane relinks the same window (same @N) when the pane is alone in it (tmux cmd-break-pane.c,
  // server_link_window), so a sole pane moved to another session keeps its window id (#531 delta review).
  if (to.kind === "new-window") return after.session === to.session && (after.windowId !== before.windowId || after.session !== before.session)
  if (to.kind === "session") return after.session === to.session
  return after.session !== before.session && (!to.name || after.session === to.name)
}
