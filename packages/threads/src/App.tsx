import { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { ActivationView } from "@/components/ActivationView"
import { ChannelView } from "@/components/ChannelView"
import { Composer } from "@/components/Composer"
import { PermissionCard } from "@/components/PermissionCard"
import { PresenceLine } from "@/components/presence/PresenceLine"
import { Sidebar } from "@/components/sidebar/Sidebar"
import { ConsoleShell } from "@/shell/ConsoleShell"
import { modShortcut, useSidebarLayout } from "@/shell/layout"
import { ViewerHeader } from "@/components/ViewerHeader"
import { laneValue, loadWidth, saveWidth } from "@/lib/chat-width"
import {
  MessageScroller,
  MessageScrollerApi,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { graphSearch, hasGraph, urlWrite } from "@/lib/graph-url"
import { specialistKey } from "@/lib/tree"
import { answerPermission, fetchSessions, fetchThread, invalidateDetails, moveThread, sendPrompt, stopAgent, type LaunchAnswer } from "@/lib/api"
import type { MoveAnswer, MoveRequest } from "@/shared/move"
import { defaultPlacement, newDraft, PREFS_KEY, readPrefs, rememberLaunch, type Draft, type DraftPrefs } from "@/lib/draft"
import type { LaunchPlacement } from "@/shared/launch"

import { matchEchoes, type OptimisticMessage } from "@/lib/optimistic"
import { splitPresence } from "@/lib/presence"
import { replyBarAgent, replyIdFor } from "@/lib/reply"
import { specialistRowsChanged, specialistTimeline } from "@/lib/specialist-events"
import { channelTimeline } from "@/lib/thread"
import {
  agentsInScope,
  defaultTarget,
  describeScope,
  scopeTrail,
  eventsInScope,
  hasAgents,
  identicalScope,
  parseScope,
  sameScope,
  sameScopeState,
  SCOPE_GRACE,
  scopeFromUrl,
  scopeRowKey,
  serialiseScope,
  trackScope,
  type Scope,
  type ScopeTrack,
} from "@/lib/scope"
import { threadReadKey } from "@/lib/readstate"
import { THEME_KEY, writeStored } from "@/lib/storage"
import { mergeLive } from "@/lib/tree"
import type { ParentPane, ThreadMeta, ThreadPayload, ViewerAgent, ViewerEvent, ViewerSession } from "@/shared/types"

/**
 * The event list is the heaviest view and the least used: it pulls the markdown stack for event bodies.
 * Loading it on demand keeps that stack out of the first paint of the thread view (XTRM-1067).
 */
const AllEventsView = lazy(() => import("@/components/AllEventsView").then((module) => ({ default: module.AllEventsView })))

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function mergeEvents(previous: ViewerEvent[], incoming: ViewerEvent[]): ViewerEvent[] {
  const byId = new Map(previous.map((event) => [event.id, event]))
  for (const event of incoming) byId.set(event.id, event)
  return [...byId.values()].sort(
    (a, b) => a.at - b.at || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0) || a.seq - b.seq,
  )
}

/** Incremental polls carry new/changed events; the window and its earlier boundary stay put. */
function mergePayload(previous: ThreadPayload | null, incoming: ThreadPayload): ThreadPayload {
  if (!previous || previous.revision !== incoming.revision) return incoming
  return {
    ...previous,
    ...incoming,
    events: mergeEvents(previous.events, incoming.events),
    hasEarlier: previous.hasEarlier,
    earlier: previous.earlier,
    earlierTurns: previous.earlierTurns,
    // A poll carries no history verdict, so it must not clear one the last backfill made.
    unreadableEarlier: incoming.unreadableEarlier ?? previous.unreadableEarlier,
  }
}

// The draft is its own chunk, fetched when a draft first opens: the cold load stays the thread view's
// (lead ruling on the P1 bundle, 2026-11-28). Its pickers use the composer's menu anatomy, not Base UI.
const NewThreadDraft = lazy(() => import("@/components/NewThreadDraft").then((module) => ({ default: module.NewThreadDraft })))
// The close dialog (XTRM-1172) and Base UI's dialog are their own chunk, fetched when Close thread… is chosen.
// The agent graph (XTRM-1181) is its own chunk, fetched when the graph first opens.
const AgentGraphView = lazy(() => import("@/components/AgentGraphView").then((module) => ({ default: module.AgentGraphView })))

function urlGraph(): boolean {
  return hasGraph(window.location.search)
}

const CloseThreadDialog = lazy(() => import("@/components/CloseThreadDialog").then((module) => ({ default: module.CloseThreadDialog })))

export default function App() {
  const shell = useSidebarLayout()
  const [sessions, setSessions] = useState<ViewerSession[]>([])
  const [discoveryError, setDiscoveryError] = useState<string | null>(null)
  const [parentPanes, setParentPanes] = useState<Record<string, ParentPane>>({})
  // The agent graph (XTRM-1181): open over the main pane; the scope underneath is kept for Esc.
  const [graphOpen, setGraphOpen] = useState(urlGraph)
  const [scope, setScope] = useState<Scope | null>(null)
  const [targetPaneId, setTargetPaneId] = useState<string | null>(null)
  // The agent a Reply click aimed the composer at (XTRM-1045); the composer shows its bar.
  const [replyPaneId, setReplyPaneId] = useState<string | null>(null)
  const [meta, setMeta] = useState<ThreadMeta | null>(null)
  const [branch, setBranch] = useState<ThreadPayload | null>(null)
  const [all, setAll] = useState<ThreadPayload | null>(null)
  const [view, setView] = useState<"channel" | "all">("channel")
  const [optimistic, setOptimistic] = useState<OptimisticMessage[]>([])
  const sendScrollRef = useRef<{ requestSendScroll: () => void } | null>(null)
  const [threadError, setThreadError] = useState<string | null>(null)
  const [earlierLoading, setEarlierLoading] = useState(false)
  const [kick, setKick] = useState(0)
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "light" ? "light" : "dark",
  )
  const [chatWidth, setChatWidth] = useState(loadWidth)
  // The New-thread draft (XTRM-1163): null while the main pane shows a thread.
  const [draft, setDraft] = useState<Draft | null>(null)
  // The draft row's spinner while the launch runs, and after it: the launched pane's row stays a spinning draft
  // row at its placement until discovery lists the real row, then it is replaced (XTRM-1168, note §5.3).
  const [draftStarting, setDraftStarting] = useState(false)
  const [pendingRow, setPendingRow] = useState<{ placement: LaunchPlacement; paneId: string; at: number } | null>(null)
  const [prefs, setPrefs] = useState<DraftPrefs>(() => readPrefs(localStorage.getItem(PREFS_KEY)))
  const [notice, setNotice] = useState<string | null>(null)
  // The last move and its undo (design note §5.5): shown for 5 s; Undo or mod+z moves it back.
  // The pane whose Close thread… dialog is open (§5.4), or null.
  const [closing, setClosing] = useState<string | null>(null)
  // The specialist activation the main pane shows read-only (XTRM-1062 §5.6), or null for the thread.
  const [activationView, setActivationView] = useState<{ paneId: string; id: string } | null>(null)
  const [moveToast, setMoveToast] = useState<{ id: number; text: string; undo: MoveRequest } | null>(null)
  const [flashKey, setFlashKey] = useState<string | null>(null)
  // Runs a discovery poll now (after a move), instead of waiting for the next interval.
  const reloadSessions = useRef<() => void>(() => undefined)
  // One root variable carries the lane width to the thread, the composer and the presence line.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--chat-lane", laneValue(chatWidth))
    saveWidth(chatWidth)
  }, [chatWidth])
  const sessionName = scope?.session ?? null
  // Remount keys use the scope's identity, not its URL: a pane scope with or without its window is one scope.
  const scopeKey = scope ? scopeRowKey(scope) : "none"
  // The server cuts the thread to the pane or window, so its newest turns are that scope's own.
  const scopePane = scope?.kind === "pane" ? scope.paneId : null
  const scopeWindow =
    scope?.kind === "window" ? (scope.windowId || (scope.window !== null ? String(scope.window) : null)) : null
  const scrollerKey = `${scopeKey}:${view}`
  // The scope of a fresh page comes from the URL. It is a request, read only until a scope has
  // resolved; after that the user's selection is never replaced by the page-open URL.
  const requestedScope = useRef<Scope | null>(parseScope(window.location.search))
  // The scope as polls see it: the last good scope plus how long its target has been absent.
  const track = useRef<ScopeTrack>({ scope: null, absent: 0 })
  const sessionsRef = useRef<ViewerSession[]>([])
  // Consecutive discovery polls that found no agent at all.
  const emptyPolls = useRef(0)
  // The session and view the thread payload belongs to; a scope change alone does not reset it.
  const stream = useRef<{ session: string | null; view: string }>({ session: null, view: "" })
  // How the next URL write is made: a click on the sidebar adds a history entry (Back works);
  // a fallback or a first resolution replaces the current one.
  const urlMode = useRef<"push" | "replace">("replace")

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    writeStored(THEME_KEY, theme)
  }, [theme])

  // The URL follows the scope: ?s=<session>[&w=<window>[&p=<pane>]], plus view=graph while the graph is open.
  useEffect(() => {
    // urlWrite alone decides (src/lib/graph-url.ts), from the scope as it is: no branch on the scope here, so a
    // close with no scope clears ?view=graph.
    const next = urlWrite(scope, graphOpen, window.location.search, window.location.pathname)
    if (next !== null) window.history[urlMode.current === "push" ? "pushState" : "replaceState"](null, "", next)
    urlMode.current = "replace"
  }, [scope, graphOpen])

  function applyTrack(next: ScopeTrack) {
    track.current = next
    if (next.scope) requestedScope.current = null
    const nextScope = next.scope
    startTransition(() => {
      setScope((current) => (sameScopeState(current, nextScope) ? current : nextScope))
    })
  }

  // One observation of what exists now (a discovery or a thread poll) advances the scope.
  function observe(view: ViewerSession[]) {
    applyTrack(trackScope(track.current, view, requestedScope.current))
  }

  // Back and Forward: read the URL again, resolve it against what exists now, and write the
  // resolved URL back, so a stale or invalid address never stays in the bar.
  useEffect(() => {
    function onPop() {
      const resolved = scopeFromUrl(window.location.search, track.current.scope, sessionsRef.current)
      const graph = urlGraph()
      setGraphOpen(graph)
      urlMode.current = "replace"
      // A history step within the same scope (the presence sheet's own entry) keeps the
      // composer target; only a scope change resets it.
      if (!resolved || !sameScope(resolved, track.current.scope)) {
        setTargetPaneId(null)
        setReplyPaneId(null)
      }
      if (!resolved) return
      applyTrack({ scope: resolved, absent: 0 })
      const search = graphSearch(serialiseScope(resolved), graph)
      if (search !== window.location.search) window.history.replaceState(null, "", search)
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- applyTrack only touches refs and a state setter
  }, [])

  useEffect(() => {
    let live = true
    async function load() {
      try {
        const payload = await fetchSessions()
        if (!live) return
        setDiscoveryError(
          payload.error ?? (payload.sessions.length ? null : "No tmux session with a running pi or claude pane."),
        )
        // One empty poll is a hiccup, not an empty tmux: the last good list stays for a few polls,
        // so the sidebar does not blank, and the scope is kept (see trackScope).
        emptyPolls.current = hasAgents(payload.sessions) ? 0 : emptyPolls.current + 1
        if (hasAgents(payload.sessions) || emptyPolls.current >= SCOPE_GRACE) {
          setSessions(payload.sessions)
          setParentPanes(payload.parentPanes ?? {})
          sessionsRef.current = payload.sessions
        }
        observe(payload.sessions)
      } catch (error) {
        if (live) setDiscoveryError(errorText(error))
      }
    }
    void load()
    reloadSessions.current = () => void load()
    const timer = window.setInterval(() => void load(), 10_000)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [kick])

  useEffect(() => {
    if (!sessionName) {
      setBranch(null)
      setAll(null)
      setMeta(null)
      return
    }
    const activeScope: "branch" | "all" = view === "all" ? "all" : "branch"
    const setPayload = activeScope === "all" ? setAll : setBranch
    const controller = new AbortController()
    let cancelled = false
    let revision: string | null = null
    let cursor: number | null = null
    let delay = 1_500
    let timer: number | undefined
    // A scope change inside one session keeps what is on screen until the scoped window arrives.
    if (stream.current.session !== sessionName || stream.current.view !== view) {
      setPayload(null)
      setOptimistic([])
    }
    stream.current = { session: sessionName, view }
    setThreadError(null)
    setEarlierLoading(false)
    invalidateDetails(sessionName)

    async function tick() {
      const started = performance.now()
      try {
        const payload = await fetchThread(
          sessionName!,
          cursor == null || revision == null
            ? { scope: activeScope, limit: 150, pane: scopePane, window: scopeWindow, signal: controller.signal }
            : { scope: activeScope, since: cursor, revision, pane: scopePane, window: scopeWindow, signal: controller.signal },
        )
        if (cancelled) return
        if (cursor == null || revision == null || payload.reset) {
          setPayload(payload)
        } else if (!payload.unchanged) {
          setPayload((previous) => mergePayload(previous, payload))
        } else {
          // No new event, but the rows can still move (a live line settled, a row's host is gone):
          // take them without disturbing the window the incremental poll keeps.
          setPayload((previous) =>
            previous && specialistRowsChanged(previous.specialists, payload.specialists)
              ? { ...previous, specialists: payload.specialists ?? [] }
              : previous,
          )
        }
        cursor = payload.cursor
        revision = payload.revision
        const nextMeta: ThreadMeta = {
          session: payload.session,
          serverId: payload.serverId,
          version: payload.version,
          agents: payload.agents,
          capturedAt: payload.capturedAt,
        }
        setMeta((previous) =>
          previous &&
          previous.session === nextMeta.session &&
          previous.serverId === nextMeta.serverId &&
          previous.version === nextMeta.version
            ? previous
            : nextMeta,
        )
        observe(mergeLive(sessionsRef.current, payload.session, nextMeta))
        setThreadError(null)
        delay = 1_500
      } catch (error) {
        if (cancelled) return
        setThreadError(errorText(error))
        delay = Math.min(10_000, Math.max(1_500, delay * 2))
      }
      const elapsed = performance.now() - started
      if (elapsed > 2_000) delay = Math.max(delay, 10_000)
      else if (elapsed > 800) delay = Math.max(delay, 5_000)
      if (!cancelled) timer = window.setTimeout(() => void tick(), delay)
    }

    void tick()
    return () => {
      cancelled = true
      controller.abort()
      if (timer != null) window.clearTimeout(timer)
    }
  }, [sessionName, view, scopePane, scopeWindow, kick])

  async function loadEarlier() {
    const active = view === "all" ? all : branch
    if (!sessionName || !active || active.earlier == null || earlierLoading) return
    const streamAtRequest = stream.current
    setEarlierLoading(true)
    try {
      const payload = await fetchThread(sessionName, {
        scope: view === "all" ? "all" : "branch",
        before: active.earlier,
        revision: active.revision,
        limit: 150,
        pane: scopePane,
        window: scopeWindow,
      })
      if (stream.current !== streamAtRequest) return
      if (payload.reset) {
        setKick((value) => value + 1)
        return
      }
      const merge = (previous: ThreadPayload | null): ThreadPayload | null =>
        previous?.revision === payload.revision && previous.earlier === active.earlier
          ? {
              ...previous,
              events: mergeEvents(previous.events, payload.events),
              hasEarlier: payload.hasEarlier,
              earlier: payload.earlier,
              earlierTurns: payload.earlierTurns,
              // Once a click reaches the unreadable record, the view keeps saying so: history is
              // append-only, so a later page that lands on readable rows does not retract it. Harmless,
              // and named under limitations in the PR body (XTRM-1225 review 6141790232).
              unreadableEarlier: payload.unreadableEarlier ?? previous.unreadableEarlier,
            }
          : previous
      if (view === "all") setAll(merge)
      else setBranch(merge)
    } catch (error) {
      if (stream.current === streamAtRequest) setThreadError(errorText(error))
    } finally {
      if (stream.current === streamAtRequest) setEarlierLoading(false)
    }
  }

  // A thread payload belongs to one session. Right after a cross-session select the previous
  // payload is still in state; it is used only while it names the session being read.
  const freshAgents = useMemo(() => {
    if (meta && meta.session === sessionName) return { session: meta.session, agents: meta.agents }
    if (branch && branch.session === sessionName) return { session: branch.session, agents: branch.agents }
    return null
  }, [meta, branch, sessionName])

  // The sidebar lists every session; the one being read refreshes with the thread poll, the
  // rest with the 10 s discovery poll.
  const liveSessions = useMemo<ViewerSession[]>(
    () => mergeLive(sessions, sessionName, freshAgents),
    [sessions, sessionName, freshAgents],
  )

  // The agents of the scope, in tree order, and the events they wrote. The payload carries the
  // whole tmux session; the scope filters it here, so no server change is needed.
  // While a target is absent for a poll or two its last agents stay on screen, so one poll that
  // drops a pane does not blank the thread.
  const lastAgents = useRef<{ key: string; agents: ViewerAgent[] } | null>(null)
  const agents = useMemo<ViewerAgent[]>(() => {
    const fresh = freshAgents ? mergeLive(sessions, sessionName, freshAgents) : sessions
    const inScope = agentsInScope(fresh, scope)
    const found = inScope.length ? inScope : agentsInScope(sessions, scope)
    const key = scope ? scopeRowKey(scope) : ""
    if (found.length) {
      lastAgents.current = { key, agents: found }
      return found
    }
    return lastAgents.current?.key === key ? lastAgents.current.agents : found
  }, [freshAgents, sessions, sessionName, scope])

  const scopeEvents = useMemo<ViewerEvent[]>(() => eventsInScope(branch?.events ?? [], agents), [branch, agents])
  const scopeAllEvents = useMemo<ViewerEvent[]>(() => eventsInScope(all?.events ?? [], agents), [all, agents])
  const scopeOptimistic = useMemo(() => {
    const ids = new Set(agents.map((agent) => agent.id))
    return optimistic.filter((message) => ids.has(message.paneId))
  }, [optimistic, agents])

  // An optimistic prompt and its transcript echo are one row. Replacing the optimistic message
  // during render (not in an effect afterwards) avoids a frame with two bubbles, and the echo
  // keeps the optimistic key so React updates the row instead of unmounting it.
  const echoView = useMemo(() => matchEchoes(scopeEvents, scopeOptimistic), [scopeEvents, scopeOptimistic])

  // The specialist lifecycle rows of this scope, read from the same payload as the events
  // (docs/design/specialist-events.md §6: no extra request). A payload from another session is
  // ignored, like the events above it.
  const specialistRows = useMemo(
    () => (branch && branch.session === sessionName ? (branch.specialists ?? []) : []),
    [branch, sessionName],
  )

  // One timeline for the thread, its presence line and the delivery rows. ChannelView must not
  // rebuild it during an unchanged poll. Specialist rows join at their own timestamps (§5).
  const timeline = useMemo(
    () => specialistTimeline(channelTimeline(scopeEvents, echoView.visible, echoView.keys), specialistRows),
    [scopeEvents, echoView, specialistRows],
  )

  // The composer addresses one agent of the scope: the one picked, else the pane itself or the
  // most recently active agent of the window or session.
  const target = useMemo(
    () => agents.find((agent) => agent.id === targetPaneId) ?? defaultTarget(agents, scope),
    [agents, targetPaneId, scope],
  )
  const label = useMemo(() => describeScope(scope, agents), [scope, agents])
  /**
   * The prompt waiting for an answer: the selected agent's own, or the first one elsewhere in the
   * fleet. A gated command blocks its agent, so it cannot be left to whoever happens to be selected
   * (operator, 2026-11-30: it fired in the terminal and the card never appeared, because another
   * agent was in view).
   */
  const awaiting = useMemo(
    () =>
      (target && target.status === "attention" && target.statusDetail ? target : null) ??
      liveSessions.flatMap((session) => session.agents).find((agent) => agent.status === "attention" && agent.statusDetail) ??
      null,
    [target, liveSessions],
  )
  const trail = useMemo(() => scopeTrail(scope, agents), [scope, agents])

  // The running agents of the scope, shown by the presence line above the composer (XTRM-1035).
  const presence = useMemo(
    () => splitPresence(timeline, agents).presence,
    [timeline, agents],
  )

  function messageAgent(agent: ViewerAgent) {
    setTargetPaneId(agent.id)
    setReplyPaneId(null)
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>("[data-composer-input]")?.focus()
    })
  }

  const replyToAgent = useCallback(
    (agent: ViewerAgent) => {
      messageAgent(agent)
      setReplyPaneId(scope ? replyIdFor(scope.kind, agent.id) : null)
    },
    [scope],
  )

  const dismissOptimistic = useCallback((id: string) => {
    setOptimistic((previous) => previous.filter((entry) => entry.id !== id))
  }, [])

  useEffect(() => {
    if (!notice) return
    const id = window.setTimeout(() => setNotice(null), 3500)
    return () => window.clearTimeout(id)
  }, [notice])

  const openDraft = useCallback(
    (placement: LaunchPlacement) => {
      const here = sessionsRef.current.flatMap((session) => session.agents)[0]
      setDraft(newDraft(placement, prefs, here?.worktree || here?.cwd || ""))
      if (shell.narrow) shell.setOpen(false)
    },
    [prefs, shell],
  )

  // The shortcut reads the scope through a ref: a key pressed right after a click must see that click's
  // scope, not the one the listener was bound with.
  const scopeRef = useRef(scope)
  scopeRef.current = scope

  // (d): Ctrl+Alt+N on Linux and Windows, Control+Option+N on macOS, matched on the physical key so a
  // layout that types a letter with AltGr still has it; a single N outside a text field is the fallback
  // (design note §5.1 "Shortcut check"). Never inside an editable field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "KeyN" || event.metaKey || event.shiftKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable=true]")) return
      const chord = event.ctrlKey && event.altKey
      const plain = !event.ctrlKey && !event.altKey
      if (!chord && !plain) return
      event.preventDefault()
      openDraft(defaultPlacement(scopeRef.current))
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [openDraft])

  // Opening or closing the graph is a history step: Back undoes it (design note §4.1).
  const toggleGraph = useCallback(() => {
    urlMode.current = "push"
    setGraphOpen((open) => !open)
    if (shell.narrow) shell.setOpen(false)
  }, [shell])
  const closeGraph = useCallback(() => {
    urlMode.current = "push"
    setGraphOpen(false)
  }, [])

  // Ctrl+Alt+G on Linux and Windows, Control+Option+G on macOS, on the physical key as Ctrl+Alt+N is.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "KeyG" || !event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable=true]")) return
      event.preventDefault()
      toggleGraph()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [toggleGraph])

  function launched(answer: LaunchAnswer, from: Draft) {
    const next = rememberLaunch(prefs, from)
    setPrefs(next)
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next))
    } catch {
      // the next draft starts from the defaults
    }
    setDraft(null)
    setDraftStarting(false)
    if (answer.paneId) setPendingRow({ placement: from.placement, paneId: answer.paneId, at: Date.now() })
    // Look for the new pane now and once more shortly after, rather than at the next 10 s poll.
    reloadSessions.current()
    window.setTimeout(() => reloadSessions.current(), 2_500)
    setNotice(`Started ${answer.branch ?? answer.paneId ?? "a thread"}${answer.session ? ` in ${answer.session}` : ""}`)
    // The new pane becomes the scope; discovery lists it within a poll, and the scope waits for it.
    if (answer.session && answer.paneId) select({ kind: "pane", session: answer.session, window: null, paneId: answer.paneId })
  }

  // A new draft replaces the previous launch's pending row, so the old one cannot come back when it closes.
  useEffect(() => {
    if (draft) setPendingRow(null)
  }, [draft])

  // The pending draft row goes once discovery lists the launched pane, or after 30 s if it never does.
  useEffect(() => {
    if (!pendingRow) return
    if (sessions.some((session) => session.agents.some((agent) => agent.paneId === pendingRow.paneId))) {
      setPendingRow(null)
      return
    }
    const id = window.setTimeout(() => {
      setPendingRow(null)
      setNotice(`${pendingRow.paneId} is still starting; check its session in tmux`)
    }, Math.max(0, 30_000 - (Date.now() - pendingRow.at)))
    return () => window.clearTimeout(id)
  }, [pendingRow, sessions])

  // --- Move (XTRM-1166, design note §5.5): no confirmation, an Undo toast, and the selection follows. ---

  async function runMove(request: MoveRequest, to: string, undoing = false) {
    const agent = "paneId" in request ? sessionsRef.current.flatMap((s) => s.agents).find((a) => a.paneId === request.paneId) : undefined
    const what = agent ? agent.name : "paneId" in request ? request.paneId : "the window"
    let answer: MoveAnswer
    try {
      answer = await moveThread(request)
    } catch (error) {
      setMoveToast(null)
      setNotice(`${undoing ? "Undo" : "Move"} failed: ${errorText(error)}`)
      return
    }
    const where = `${answer.session} › ${answer.windowName || `window ${answer.window}`}`
    if (answer.paneId) {
      select({ kind: "pane", session: answer.session, window: answer.window, windowId: answer.windowId, paneId: answer.paneId })
      setFlashKey(`p:${answer.paneId}`)
    } else {
      select({ kind: "window", session: answer.session, window: answer.window, windowId: answer.windowId })
      setFlashKey(`w:${answer.session}:${answer.windowId}`)
    }
    reloadSessions.current()
    if (undoing) {
      setMoveToast(null)
      setNotice(`Moved ${what} back to ${where}`)
    } else {
      // A move that landed although tmux exited non-zero (a tmux.conf hook) says so (#531 delta review).
      const warned = answer.warnings?.length ? `, but tmux reported: ${answer.warnings.join("; ")}` : ""
      setMoveToast({ id: Date.now(), text: `Moved ${what} to ${answer.paneId ? where : to}${warned}`, undo: answer.undo })
    }
  }

  useEffect(() => {
    if (!flashKey) return
    const id = window.setTimeout(() => setFlashKey(null), 1_000)
    return () => window.clearTimeout(id)
  }, [flashKey])

  useEffect(() => {
    if (!moveToast) return
    const id = window.setTimeout(() => setMoveToast(null), 5_000)
    // mod+z while the toast shows, never inside a text field (where it is the field's own undo).
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "z" || event.shiftKey || event.altKey || !(event.ctrlKey || event.metaKey)) return
      const target = event.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable=true]")) return
      event.preventDefault()
      void runMove(moveToast.undo, "", true)
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.clearTimeout(id)
      window.removeEventListener("keydown", onKey)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runMove reads refs and setters; the toast id is the key
  }, [moveToast])

  function select(next: Scope) {
    // Choosing a thread or a pane leaves the read-only activation view.
    setActivationView(null)
    if (sameScope(next, scope)) {
      // The same target: no history entry. A pane opened without its window learns it quietly.
      if (!identicalScope(next, scope)) {
        urlMode.current = "replace"
        applyTrack({ scope: next, absent: 0 })
      }
      return
    }
    if (next.session !== sessionName) setView("channel")
    urlMode.current = "push"
    setTargetPaneId(null)
    setReplyPaneId(null)
    applyTrack({ scope: next, absent: 0 })
  }

  async function handleSend(agent: ViewerAgent, text: string) {
    const message: OptimisticMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      paneId: agent.id,
      agentName: agent.name,
      text,
      at: Date.now(),
      status: "sending",
    }
    setOptimistic((previous) => [...previous, message])
    // A send is an explicit request for the newest row; the scroller keeps it pinned until a gesture.
    sendScrollRef.current?.requestSendScroll()
    try {
      await sendPrompt(agent.paneId, text)
      setOptimistic((previous) =>
        previous.map((entry) => (entry.id === message.id ? { ...entry, status: "sent" } : entry)),
      )
    } catch (error) {
      const text = errorText(error)
      setOptimistic((previous) =>
        previous.map((entry) =>
          entry.id === message.id ? { ...entry, status: "error", error: text } : entry,
        ),
      )
      throw error
    }
  }

  // A stop is one Escape to that agent's own pane (XTRM-1088). Nothing is faked locally: the thread poll
  // reports the aborted turn and the presence poll reports the status the pane settles into.
  async function handleStop(agent: ViewerAgent) {
    await stopAgent(agent.paneId)
  }

  return (
    <ConsoleShell
      layout={shell}
      sidebar={
        <Sidebar
          sessions={liveSessions}
          scope={scope}
          onSelect={(next) => {
            select(next)
            if (shell.narrow) shell.setOpen(false)
          }}
          onCollapse={() => shell.setOpen(false)}
          activationKey={activationView ? specialistKey(activationView.paneId, activationView.id) : null}
          onSelectActivation={(paneId, id) => setActivationView({ paneId, id })}
          onNewThread={openDraft}
          onMove={(request, to) => void runMove(request, to)}
          onCloseThread={setClosing}
          flashKey={flashKey}
          draftRow={
            draft
              ? { placement: draft.placement, state: draftStarting ? "starting" : "idle" }
              : pendingRow
                ? { placement: pendingRow.placement, state: "starting" }
                : null
          }
          onNotice={setNotice}
          emptyText={discoveryError}
          onToggleGraph={toggleGraph}
          graphOpen={graphOpen}
          theme={theme}
          onThemeChange={(next) => setTheme(next)}
          chatWidth={chatWidth}
          onChatWidthChange={setChatWidth}
        />
      }
    >
      {graphOpen ? (
        <Suspense fallback={<div data-testid="graph-loading" className="flex-1" />}>
          <AgentGraphView
            sessions={liveSessions}
            parentPanes={parentPanes}
            currentPaneId={scope?.kind === "pane" ? scope.paneId : null}
            narrow={shell.narrow}
            sidebarOpen={shell.open}
            theme={theme}
            onOpen={(agent) => {
              urlMode.current = "push"
              setGraphOpen(false)
              select({ kind: "pane", session: agent.tmuxSession, window: agent.windowIndex, windowId: agent.windowId, paneId: agent.paneId })
            }}
            onClose={closeGraph}
            onOpenSidebar={() => shell.setOpen(true)}
            onToggleTheme={() => setTheme((value) => (value === "dark" ? "light" : "dark"))}
          />
        </Suspense>
      ) : null}

      {graphOpen ? null : <ViewerHeader
        trail={trail}
        role={label?.role ?? null}
        onScopeSelect={select}
        view={view}
        onViewChange={setView}
        sidebarOpen={shell.open}
        onOpenSidebar={() => shell.setOpen(true)}
        onNewThread={() => openDraft(defaultPlacement(scope))}
      />}

      {closing ? (
        <Suspense fallback={null}>
          <CloseThreadDialog
            paneId={closing}
            // The live agent from the sessions poll: its state turns the actions off while it works (F10).
            agent={liveSessions.flatMap((session) => session.agents).find((agent) => agent.paneId === closing) ?? null}
            onDismiss={() => setClosing(null)}
            onNotice={setNotice}
            onChanged={() => reloadSessions.current()}
          />
        </Suspense>
      ) : null}

      {notice ? (
        <div role="status" data-testid="notice" className="pointer-events-none fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-md bg-raised px-3 py-1.5 text-xs text-ink shadow-float">
          {notice}
        </div>
      ) : null}

      {moveToast ? (
        <div
          role="status"
          data-testid="move-toast"
          className="fixed bottom-20 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-md bg-raised px-3 py-1.5 text-xs text-ink shadow-float"
        >
          <span>{moveToast.text}</span>
          <button
            type="button"
            data-move-undo=""
            onClick={() => void runMove(moveToast.undo, "", true)}
            className="font-medium text-ink-muted underline-offset-2 hover:text-ink hover:underline"
            title={`Undo (${modShortcut("Z")})`}
          >
            Undo
          </button>
        </div>
      ) : null}

      {threadError ? (
        <div className="flex shrink-0 items-center gap-2 bg-danger/5 px-4 py-1.5 text-2xs text-danger sm:px-5">
          <span className="truncate">{threadError}</span>
          <button
            type="button"
            onClick={() => setKick((value) => value + 1)}
            className="ml-auto shrink-0 text-ink-muted underline-offset-2 hover:text-ink hover:underline"
          >
            Retry
          </button>
        </div>
      ) : null}

      {graphOpen ? null : draft ? (
        <Suspense fallback={<div data-testid="draft-loading" className="flex-1" />}>
          <NewThreadDraft
            draft={draft}
            onChange={(next) => setDraft((current) => (typeof next === "function" ? (current ? next(current) : current) : next))}
            prefs={prefs}
            onClose={() => {
              setDraft(null)
              setDraftStarting(false)
            }}
            onLaunched={launched}
            onNotice={setNotice}
            onStarting={setDraftStarting}
          />
        </Suspense>
      ) : activationView ? (
        <ActivationView paneId={activationView.paneId} activationId={activationView.id} onBack={() => setActivationView(null)} />
      ) : !sessionName ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="text-sm text-ink-muted">{discoveryError ?? "Looking for tmux sessions…"}</div>
          <div data-testid="empty-hint" className="text-xs text-ink-muted">
            Press Ctrl Alt N or use + on Sessions to start a thread
          </div>
          <div className="max-w-md text-xs text-ink-muted">
            The viewer reads pi session files from ~/.pi/agent/sessions and injects prompts with
            tmux send-keys. It never attaches to a pane.
          </div>
          <button
            type="button"
            onClick={() => setKick((value) => value + 1)}
            className="rounded-md bg-control px-2.5 py-1 text-xs text-ink-muted hover:bg-hover"
          >
            Rescan
          </button>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1">
            <MessageScrollerProvider threadKey={scrollerKey}>
              <MessageScrollerApi onReady={(api) => (sendScrollRef.current = api)} />
              <MessageScroller>
                <MessageScrollerViewport>
                  <MessageScrollerContent
                    className={
                      view === "channel"
                        ? "xtrm-lane-padded mx-auto w-full gap-6 px-3 pt-5 pb-8 sm:px-12"
                        : "mx-auto w-full max-w-5xl gap-3 px-4 pt-0 pb-8 sm:px-5"
                    }
                  >
                    {view === "channel" ? (
                      branch ? (
                        <ChannelView
                          timeline={timeline}
                          agents={agents}
                          session={branch.session}
                          readKey={threadReadKey(branch.serverId, scope ? scopeRowKey(scope) : branch.session)}
                          legacyReadKeys={[
                            scope ? scopeRowKey(scope) : branch.session,
                            `${branch.session}:${agents
                              .map((agent) => agent.id)
                              .sort()
                              .join(",")}`,
                          ]}
                          onDismissOptimistic={dismissOptimistic}
                          hasEarlier={branch.hasEarlier}
                          earlierTurns={branch.earlierTurns}
                          unreadableEarlier={branch.unreadableEarlier}
                          skipped={branch.skipped}
                          earlierLoading={earlierLoading}
                          onLoadEarlier={() => void loadEarlier()}
                          onReply={replyToAgent}
                          onOpenActivation={(paneId, id) => setActivationView({ paneId, id })}
                        />
                      ) : (
                        <div data-testid="thread-loading" className="py-20 text-center text-xs text-ink-muted">Loading thread…</div>
                      )
                    ) : all ? (
                      <Suspense fallback={<div className="py-20 text-center text-xs text-ink-muted">Loading events…</div>}>
                        <AllEventsView
                          key={scopeKey}
                          events={scopeAllEvents}
                          agents={agents}
                          session={all.session}
                          hasEarlier={all.hasEarlier}
                          earlierTurns={all.earlierTurns}
                          unreadableEarlier={all.unreadableEarlier}
                          skipped={all.skipped}
                          earlierLoading={earlierLoading}
                          onLoadEarlier={() => void loadEarlier()}
                        />
                      </Suspense>
                    ) : (
                      <div data-testid="thread-loading" className="py-20 text-center text-xs text-ink-muted">Loading events…</div>
                    )}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                <MessageScrollerButton direction="end" />
              </MessageScroller>
            </MessageScrollerProvider>
          </div>

          <div className="shrink-0 bg-canvas px-3 pt-1 sm:px-12">
            <PresenceLine
              entries={presence}
              session={branch?.session ?? sessionName ?? ""}
              onMessage={messageAgent}
              onOpenPane={(agent) =>
                select({
                  kind: "pane",
                  session: agent.tmuxSession,
                  window: agent.windowIndex,
                  windowId: agent.windowId,
                  paneId: agent.paneId,
                })
              }
            />
          </div>

          {awaiting ? (
            <PermissionCard
              agent={awaiting}
              onAnswer={async (action) => {
                const answer = await answerPermission(awaiting.paneId, action)
                // A session poll is 10 s, so the card would sit answered-but-open for the rest of it.
                // Read once now, then a few more times while the pane settles (XTRM-1192).
                reloadSessions.current()
                const settle = answer.cleared ? 2 : 5
                for (let step = 1; step <= settle; step += 1) {
                  window.setTimeout(() => reloadSessions.current(), 250 * step)
                }
              }}
            />
          ) : null}

          <Composer
            agents={agents}
            target={target}
            onTargetChange={(agent) => {
              setTargetPaneId(agent.id)
              setReplyPaneId(null)
            }}
            replyTo={replyBarAgent(replyPaneId, target)}
            onClearReply={() => setReplyPaneId(null)}
            onSend={handleSend}
            onStop={handleStop}
            disabled={!agents.length}
          />
        </>
      )}
    </ConsoleShell>
  )
}
