import { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { ActivationView } from "@/components/ActivationView"
import { ChannelView } from "@/components/ChannelView"
import { ChatComposerLayout } from "@/components/ChatComposerLayout"
import { Composer } from "@/components/Composer"
import { ComposerDock, ComposerDockRegion } from "@/components/ComposerDock"
import { OperatorRequests } from "@/components/PermissionCard"
import { PresenceLine } from "@/components/presence/PresenceLine"
import { Sidebar } from "@/components/sidebar/Sidebar"
import { ConsoleShell } from "@/shell/ConsoleShell"
import { isShortcutSuppressed, modShortcut, useInspectorWidth, useSidebarLayout } from "@/shell/layout"
import { ViewerHeader } from "@/components/ViewerHeader"
import { InspectorDock, type InspectorMode } from "@/components/inspector/InspectorDock"
import type { InspectorRef } from "@/lib/inspector-overview"
import { laneValue, loadWidth, saveWidth } from "@/lib/chat-width"
import {
  MessageScroller,
  MessageScrollerApi,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { chainRunOf, chainStepOf, graphSearch, hasChains, hasGraph, urlWrite, type UrlView } from "@/lib/graph-url"
import { reconnectDelay, STREAM_FALLBACK_MS, subscribeHost, supportsHostStream, viewerTransport } from "@/lib/host-stream"
import { DetailIdentity } from "@/lib/details"
import { placeHost } from "@/lib/host-glyph"
import { agentInstanceKey, paneOnServer } from "@/shared/agent-key"
import { activationAction, answerPermission, fetchSessions, fetchThread, invalidateDetails, moveThread, sendPrompt, stopAgent, type ActivationLocation, type LaunchAnswer } from "@/lib/api"
import type { MoveAnswer, MoveRequest } from "@/shared/move"
import { defaultPlacement, newDraft, PREFS_KEY, readPrefs, rememberLaunch, type Draft, type DraftPrefs } from "@/lib/draft"
import type { LaunchPlacement } from "@/shared/launch"
import type { ActivationMenuAction } from "@/lib/menus"

import { matchEchoes, optimisticInScope, type OptimisticMessage } from "@/lib/optimistic"
import { splitPresence, specialistPresence } from "@/lib/presence"
import { displayAgentName } from "@/lib/format"
import { replyBarAgent, replyIdFor } from "@/lib/reply"
import { specialistRowsChanged, specialistTimeline } from "@/lib/specialist-events"
import { externalSystemTimeline } from "@/lib/system-events"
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
  scopeForAgent,
  scopeRowKey,
  serialiseScope,
  trackScope,
  type Scope,
  type ScopeTrack,
} from "@/lib/scope"
import { legacyThreadReadKeys, threadReadKey } from "@/lib/readstate"
import { THEME_KEY, writeStored } from "@/lib/storage"
import { mergeLive, mergeThreadMeta, specialistRowKey } from "@/lib/tree"
import type { ParentPane, SessionsPayload, ThreadMeta, ThreadPayload, ViewerAgent, ViewerEvent, ViewerSession } from "@/shared/types"

/**
 * The event list is the heaviest view and the least used: it pulls the markdown stack for event bodies.
 * Loading it on demand keeps that stack out of the first paint of the thread view (XTRM-1067).
 */
const AllEventsView = lazy(() => import("@/components/AllEventsView").then((module) => ({ default: module.AllEventsView })))

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectedPane(agent: ViewerAgent) {
  if (!agent.tmuxEpoch || !agent.tmuxServer) return undefined
  return { generation: `${agent.tmuxEpoch}:${agent.tmuxServer}`, panePid: agent.panePid }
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

function reconcileFullPage(previous: ThreadPayload | null, incoming: ThreadPayload): ThreadPayload {
  if (!previous || incoming.reset || previous.revision !== incoming.revision) return incoming
  if (previous.cursor !== incoming.cursor) {
    const tail = new Set(incoming.events.map((event) => event.id))
    if (!previous.events.some((event) => tail.has(event.id))) return incoming
  }
  return mergePayload(previous, incoming)
}

// The draft is its own chunk, fetched when a draft first opens: the cold load stays the thread view's
// (lead ruling on the P1 bundle, 2026-11-28). Its pickers use the composer's menu anatomy, not Base UI.
const NewThreadDraft = lazy(() => import("@/components/NewThreadDraft").then((module) => ({ default: module.NewThreadDraft })))
// The close dialog (XTRM-1172) and Base UI's dialog are their own chunk, fetched when Close thread… is chosen.
// The agent graph (XTRM-1181) is its own chunk, fetched when the graph first opens.
const AgentGraphView = lazy(() => import("@/components/AgentGraphView").then((module) => ({ default: module.AgentGraphView })))
// The chain-run read path (XTRM-1289) is its own chunk too: a run list and one run's facts are not
// on the path to reading a thread.
const ChainView = lazy(() => import("@/components/ChainView").then((module) => ({ default: module.ChainView })))

function urlGraph(): boolean {
  return hasGraph(window.location.search)
}

/** The chain run the address names, or null. The view is requested by `view=chains`. */
function urlChainRequest(): { requested: boolean; run: string | null; step: string | null } {
  const requested = hasChains(window.location.search)
  return {
    requested,
    run: chainRunOf(window.location.search),
    // A step is only an address inside a run: a step with no run would open nothing.
    step: requested ? chainStepOf(window.location.search) : null,
  }
}

const CloseThreadDialog = lazy(() => import("@/components/CloseThreadDialog").then((module) => ({ default: module.CloseThreadDialog })))

export default function App() {
  const shell = useSidebarLayout()
  const [sessions, setSessions] = useState<ViewerSession[]>([])
  const [localHostId, setLocalHostId] = useState<string | null>(null)
  const [unavailableServer, setUnavailableServer] = useState<string | null>(null)
  const [discoveryError, setDiscoveryError] = useState<string | null>(null)
  const [parentPanes, setParentPanes] = useState<Record<string, ParentPane>>({})
  // The agent graph (XTRM-1181): open over the main pane; the scope underneath is kept for Esc.
  const [graphOpen, setGraphOpen] = useState(urlGraph)
  // The chain-run view (XTRM-1289): its own full-page surface, with the run it has open (or null for
  // the list). Both ride on the address, so reload and Back keep them, exactly as the graph does.
  const initialChain = urlChainRequest()
  const [chainView, setChainView] = useState<{ requested: boolean; run: string | null; step: string | null }>(initialChain)
  const chainOpen = chainView.requested
  const [scope, setScope] = useState<Scope | null>(null)
  const [inspectorWidth, setInspectorWidth] = useInspectorWidth()
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("collapsed")
  const [inspectorLastMode, setInspectorLastMode] = useState<Exclude<InspectorMode, "collapsed">>("floating")
  const [lockedInspector, setLockedInspector] = useState<{ scope: Scope; agents: ViewerAgent[]; timeline: ReturnType<typeof channelTimeline> } | null>(null)
  const [inspectorSelection, setInspectorSelection] = useState<{ key: string; ref: InspectorRef } | null>(null)
  const changeInspectorMode = useCallback((mode: InspectorMode) => {
    setInspectorMode(mode)
    if (mode !== "collapsed") setInspectorLastMode(mode)
  }, [])
  const openInspector = useCallback(() => changeInspectorMode(inspectorLastMode), [changeInspectorMode, inspectorLastMode])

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
  const [activationView, setActivationView] = useState<{
    paneId: string; id: string; key: string; readOnly: boolean; dispatcherLabel: string; location?: ActivationLocation
  } | null>(null)
  const [moveToast, setMoveToast] = useState<{ id: number; text: string; undo: MoveRequest } | null>(null)
  const [flashKey, setFlashKey] = useState<string | null>(null)
  // Runs a discovery poll now (after a move), instead of waiting for the next interval.
  const reloadSessions = useRef<() => void>(() => undefined)
  const [streamSupported, setStreamSupported] = useState<boolean | null>(null)
  const [streamOnline, setStreamOnline] = useState(false)
  const [streamDegraded, setStreamDegraded] = useState(false)
  // One place decides which transport the viewer uses, so the panels and the polls cannot disagree.
  const transport = viewerTransport({ supported: streamSupported, online: streamOnline, degraded: streamDegraded })
  const [viewerId] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join("-"))
  // One root variable carries the lane width to the thread, the composer and the presence line.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--chat-lane", laneValue(chatWidth))
    saveWidth(chatWidth)
  }, [chatWidth])
  const sessionName = scope?.session ?? null
  const scopeHost = scope?.host ?? null
  const scopeSocket = scope?.tmuxServer ?? null
  const selectedHost = scopeHost ?? localHostId
  const ownsScope = useCallback((payload: ThreadMeta | null): boolean =>
    payload !== null && payload.session === sessionName &&
    (selectedHost === null || payload.host === undefined || payload.host === selectedHost) &&
    (scopeSocket === null ? payload.defaultSocket !== false : payload.tmuxServer === scopeSocket),
  [sessionName, selectedHost, scopeSocket])
  const scopedBranch = ownsScope(branch) ? branch : null
  const scopedAll = ownsScope(all) ? all : null
  // Remount keys use the scope's identity, not its URL: a pane scope with or without its window is one scope.
  const scopeKey = scope ? scopeRowKey(scope) : "none"
  // The server cuts the thread to the pane or window, so its newest turns are that scope's own.
  const scopePane = scope?.kind === "pane" ? scope.paneId : null
  const scopeWindow =
    scope?.kind === "window" ? (scope.windowId || (scope.window !== null ? String(scope.window) : null)) : null
  const activeThread = view === "channel" ? scopedBranch : scopedAll
  const scrollerKey = JSON.stringify([scopeKey, scopeHost, scopeSocket, view, activeThread?.host, activeThread?.serverId])
  // The scope of a fresh page comes from the URL. It is a request, read only until a scope has
  // resolved; after that the user's selection is never replaced by the page-open URL.
  const requestedScope = useRef<Scope | null>(parseScope(window.location.search))
  // The scope as polls see it: the last good scope plus how long its target has been absent.
  const track = useRef<ScopeTrack>({ scope: null, absent: 0 })
  const sessionsRef = useRef<ViewerSession[]>([])
  // Consecutive discovery polls that found no agent at all.
  const emptyPolls = useRef(0)
  // The session and view the thread payload belongs to; a scope change alone does not reset it.
  const stream = useRef({ key: "", view: "" })
  const sessionKey = JSON.stringify([scopeHost, scopeSocket, sessionName])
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
    const view: UrlView = chainOpen ? "chains" : graphOpen ? "graph" : null
    const next = urlWrite(scope, view, window.location.search, window.location.pathname, chainView.run, chainView.step)
    if (next !== null) window.history[urlMode.current === "push" ? "pushState" : "replaceState"](null, "", next)
    urlMode.current = "replace"
  }, [scope, graphOpen, chainOpen, chainView.run, chainView.step])

  function applyTrack(next: ScopeTrack) {
    track.current = next
    if (next.scope) requestedScope.current = null
    const unavailable = requestedScope.current?.tmuxServer ?? requestedScope.current?.host ?? null
    setUnavailableServer(unavailable)
    if (unavailable !== null) setActivationView(null)
    const nextScope = next.scope
    startTransition(() => {
      setScope((current) => (sameScopeState(current, nextScope) ? current : nextScope))
    })
  }

  // One observation of what exists now (a discovery or a thread poll) advances the scope.
  function observe(view: ViewerSession[], grace = SCOPE_GRACE) {
    const current = track.current.scope
    const next = trackScope(track.current, view, requestedScope.current, "xx", grace)
    if (!next.scope && current && (current.host !== undefined || current.tmuxServer !== undefined)) requestedScope.current = current
    applyTrack(next)
  }

  function acceptSessions(payload: SessionsPayload, authoritative = false) {
    setDiscoveryError(
      payload.error ?? (payload.sessions.some((session) => session.defaultSocket !== false)
        ? null
        : payload.sessions.length
          ? "No agents on the default tmux socket. Choose an available session from the sidebar."
          : "No tmux session with a running pi or claude pane."),
    )
    emptyPolls.current = hasAgents(payload.sessions) ? 0 : emptyPolls.current + 1
    if ((authoritative && !payload.error) || hasAgents(payload.sessions) || emptyPolls.current >= SCOPE_GRACE) {
      setSessions(payload.sessions)
      setLocalHostId(payload.localHostId ?? null)
      setParentPanes(payload.parentPanes ?? {})
      sessionsRef.current = payload.sessions
    }
    observe(payload.sessions, authoritative && !payload.error ? 1 : SCOPE_GRACE)
  }

  function acceptThreadMeta(payload: ThreadPayload, advanceScope: boolean) {
    const nextMeta: ThreadMeta = {
      session: payload.session,
      host: payload.host,
      tmuxServer: payload.tmuxServer,
      defaultSocket: payload.defaultSocket,
      serverId: payload.serverId,
      generation: payload.generation,
      version: payload.version,
      agents: payload.agents,
      capturedAt: payload.capturedAt,
    }
    setMeta((previous) => mergeThreadMeta(previous, nextMeta))
    if (advanceScope) observe(mergeLive(sessionsRef.current, payload.session, nextMeta))
    setThreadError(null)
  }

  // Back and Forward: read the URL again, resolve it against what exists now, and write the
  // resolved URL back, so a stale or invalid address never stays in the bar.
  useEffect(() => {
    function onPop() {
      requestedScope.current = parseScope(window.location.search)
      const resolved = scopeFromUrl(window.location.search, track.current.scope, sessionsRef.current)
      const graph = urlGraph()
      setGraphOpen(graph)
      setChainView(urlChainRequest())
      urlMode.current = "replace"
      // A history step within the same scope (the presence sheet's own entry) keeps the
      // composer target; only a scope change resets it.
      if (!resolved || !sameScope(resolved, track.current.scope)) {
        setTargetPaneId(null)
        setReplyPaneId(null)
      }
      applyTrack({ scope: resolved, absent: 0 })
      if (!resolved) return
      const search = graphSearch(serialiseScope(resolved), graph)
      if (search !== window.location.search) window.history.replaceState(null, "", search)
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- applyTrack only touches refs and a state setter
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void supportsHostStream(controller.signal).then((supported) => {
      if (!controller.signal.aborted) setStreamSupported(supported)
    })
    return () => controller.abort()
  }, [])

  // A stream that never connects must degrade into the polls instead of an empty sidebar: give it
  // STREAM_FALLBACK_MS, then say so and poll. The stream keeps retrying underneath.
  // Degradation is a fact about data, not about connection events: the reconnect loop reports a
  // failure every second or two, so a deadline measured from the last failure never arrives. The
  // stream is stale when no frame at all — heartbeat included — has arrived for the fallback window.
  const streamFrameAt = useRef(Date.now())
  useEffect(() => {
    if (streamSupported !== true) return
    const timer = window.setInterval(() => {
      setStreamDegraded(Date.now() - streamFrameAt.current >= STREAM_FALLBACK_MS)
    }, 2_000)
    return () => window.clearInterval(timer)
  }, [streamSupported])

  useEffect(() => {
    let live = true
    async function load() {
      try {
        const payload = await fetchSessions()
        if (live) acceptSessions(payload)
      } catch (error) {
        if (live) setDiscoveryError(errorText(error))
      }
    }
    if (!transport.poll) {
      reloadSessions.current = () => undefined
      return () => { live = false }
    }
    reloadSessions.current = () => void load()
    void load()
    const timer = window.setInterval(() => void load(), 10_000)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [kick, transport.poll])

  useEffect(() => {
    if (!transport.poll) return
    if (!sessionName) {
      stream.current = { key: "", view }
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
    if (stream.current.key !== sessionKey || stream.current.view !== view) {
      setPayload(null)
      setOptimistic([])
    }
    stream.current = { key: sessionKey, view }
    setThreadError(null)
    setEarlierLoading(false)
    invalidateDetails(sessionName)

    async function tick() {
      const started = performance.now()
      try {
        const payload = await fetchThread(
          sessionName!,
          cursor == null || revision == null
            ? { scope: activeScope, host: scopeHost, tmuxServer: scopeSocket, limit: 150, pane: scopePane, window: scopeWindow, signal: controller.signal }
            : { scope: activeScope, host: scopeHost, tmuxServer: scopeSocket, since: cursor, revision, pane: scopePane, window: scopeWindow, signal: controller.signal },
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
        acceptThreadMeta(payload, true)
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
  }, [sessionName, sessionKey, scopeHost, scopeSocket, view, scopePane, scopeWindow, kick, transport.poll])

  useEffect(() => {
    if (!streamSupported) return
    const query = new URLSearchParams({ viewer: viewerId })
    const activeScope = view === "all" ? "all" : "branch"
    const setPayload = activeScope === "all" ? setAll : setBranch
    if (sessionName !== null) {
      query.set("session", sessionName)
      query.set("scope", activeScope)
      if (scopeHost !== null) query.set("h", scopeHost)
      if (scopeSocket !== null) query.set("t", scopeSocket)
      if (scopePane !== null) query.set("p", scopePane)
      if (scopeWindow !== null) query.set("w", scopeWindow)
      invalidateDetails(sessionName)
    }
    if (stream.current.key !== sessionKey || stream.current.view !== view) {
      setPayload(null)
      setOptimistic([])
    }
    stream.current = { key: sessionKey, view }
    setEarlierLoading(false)
    const controller = new AbortController()
    let fetching = false
    let recoveryPending = false
    let recoveryAttempt = 0
    let recoveryTimer: ReturnType<typeof setTimeout> | null = null
    let sequence = 0
    let unavailable = false
    let completeRevision: string | null = null

    function fetchCurrentPage() {
      if (!recoveryPending || fetching || recoveryTimer !== null || sessionName === null || controller.signal.aborted) return
      fetching = true
      recoveryPending = false
      const beforeFetch = sequence
      void fetchThread(sessionName, {
        scope: activeScope, host: scopeHost, tmuxServer: scopeSocket, pane: scopePane,
        window: scopeWindow, limit: 150, signal: controller.signal,
      }).then((payload) => {
        if (controller.signal.aborted || unavailable) return
        recoveryAttempt = 0
        const needsBase = completeRevision !== payload.revision
        completeRevision = payload.revision
        setPayload((previous) => {
          if (!previous || previous.revision !== payload.revision) return sequence === beforeFetch ? payload : previous
          if (needsBase) return previous.cursor > payload.cursor ? mergePayload(payload, previous) : payload
          return previous.cursor > payload.cursor ? previous : reconcileFullPage(previous, payload)
        })
        if (sequence === beforeFetch) acceptThreadMeta(payload, false)
      }, (error) => {
        if (controller.signal.aborted || unavailable) return
        setThreadError(errorText(error))
        recoveryPending = true
        recoveryTimer = setTimeout(() => {
          recoveryTimer = null
          fetchCurrentPage()
        }, reconnectDelay(recoveryAttempt++))
      }).finally(() => {
        fetching = false
        fetchCurrentPage()
      })
    }

    const close = subscribeHost(`/api/stream?${query}`, {
      onFrame: () => { streamFrameAt.current = Date.now() },
      onSessions: (payload) => acceptSessions(payload, true),
      onThread: (payload, full) => {
        unavailable = false
        sequence += 1
        if (full) completeRevision = payload.revision
        setPayload((previous) => full ? reconcileFullPage(previous, payload) : mergePayload(previous, payload))
        acceptThreadMeta(payload, false)
      },
      onThreadFetch: () => {
        unavailable = false
        recoveryPending = true
        fetchCurrentPage()
      },
      onThreadError: (message) => {
        unavailable = true
        completeRevision = null
        recoveryPending = false
        if (recoveryTimer !== null) clearTimeout(recoveryTimer)
        recoveryTimer = null
        setPayload(null)
        setMeta(null)
        setThreadError(message)
      },
      onConnection: (connected) => {
        setStreamOnline(connected)
        if (!connected) {
          setClosing(null)
          setDiscoveryError("Reconnecting to Threads…")
          if (sessionName !== null) setThreadError("Reconnecting to Threads…")
        }
      },
    })
    return () => {
      controller.abort()
      if (recoveryTimer !== null) clearTimeout(recoveryTimer)
      close()
    }
  }, [kick, sessionName, sessionKey, scopeHost, scopeSocket, scopePane, scopeWindow, streamSupported, view, viewerId])

  async function loadEarlier() {
    const active = activeThread
    if (!sessionName || !active || active.earlier == null || earlierLoading) return
    const streamAtRequest = stream.current
    setEarlierLoading(true)
    try {
      const payload = await fetchThread(sessionName, {
        scope: view === "all" ? "all" : "branch",
        host: scopeHost,
        tmuxServer: scopeSocket,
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
    return ownsScope(meta) ? meta : scopedBranch
  }, [meta, scopedBranch, ownsScope])

  // The sidebar lists every session; the one being read refreshes with the thread poll, the
  // rest with the 10 s discovery poll.
  const liveSessions = useMemo<ViewerSession[]>(
    () => mergeLive(sessions, sessionName, freshAgents),
    [sessions, sessionName, freshAgents],
  )
  const localSessions = useMemo(
    () => liveSessions.filter((session) => session.defaultSocket !== false && (session.host === undefined || session.host === localHostId)),
    [liveSessions, localHostId],
  )
  const localAgents = useMemo(() => localSessions.flatMap((session) => session.agents), [localSessions])
  const localKeys = useMemo(() => new Set(localAgents.map((agent) => paneOnServer(agent, agent.paneId))), [localAgents])
  const controlReady = transport.writes

  /**
   * A specialist row's menu, executed against the runtime's own channel (§5.6). The host is the
   * authority: every path re-reads discovery afterwards and never predicts the outcome. A timeout is
   * reported as an unknown result because a queued mutation may still apply, and Stop asks first.
   */
  async function runActivationControl(action: ActivationMenuAction) {
    if (action.kind === "activation-open") {
      const agent = liveSessions.flatMap((entry) => entry.agents).find((candidate) => candidate.paneId === action.paneId)
      if (agent) openActivation(agent, action.activationId, action.rowKey)
      return
    }
    if (action.kind === "activation-stop") {
      const confirmed = window.confirm(
        `Stop ${action.specialist} ${action.activationId}? Its session is disposed and an open ask goes unanswered.`,
      )
      if (!confirmed) return
    }
    try {
      const result = await activationAction(
        action.paneId,
        action.activationId,
        action.kind === "activation-stop" ? "stop" : "retry",
        action.kind === "activation-stop" ? { reason: "stopped from the viewer" } : {},
      )
      reloadSessions.current()
      if (!result.ok) setNotice("The host did not answer in time. The outcome is unknown — it may still apply, so the row has been re-read.")
      else setNotice(action.kind === "activation-stop" ? `Stopped ${action.activationId}` : `Retried ${action.activationId}`)
    } catch (error) {
      setNotice(`Activation ${action.kind === "activation-stop" ? "stop" : "retry"} failed: ${errorText(error)}`)
    }
  }

  function openActivation(agent: ViewerAgent, id: string, key?: string) {
    const pane = paneOnServer(agent, agent.paneId)
    const session = liveSessions.find((entry) => entry.name === agent.tmuxSession &&
      entry.agents.some((candidate) => paneOnServer(candidate, candidate.paneId) === pane))
    if (!session) return
    const { name, host, tmuxServer, serverId, generation } = session
    const localActions = localKeys.has(pane)
    setActivationView({
      paneId: agent.paneId, id, readOnly: !localActions,
      dispatcherLabel: displayAgentName(agent.name, agent.repo, agent.provider),
      key: key ?? specialistRowKey({ host, tmuxServer, localActions }, agent.paneId, id),
      // The epoch travels with the location: the server compares it against the live pane and
      // refuses the request when a restart replaced the instance behind this row.
      location: { session: name, host, tmuxServer, serverId, generation },
    })
  }

  // The agents of the scope, in tree order, and the events they wrote. The payload carries the
  // whole tmux session; the scope filters it here, so no server change is needed.
  // While a target is absent for a poll or two its last agents stay on screen, so one poll that
  // drops a pane does not blank the thread.
  const lastAgents = useRef<{ key: string; agents: ViewerAgent[] } | null>(null)
  const agents = useMemo<ViewerAgent[]>(() => {
    const fresh = freshAgents ? mergeLive(sessions, sessionName, freshAgents) : sessions
    const inScope = agentsInScope(fresh, scope)
    const found = inScope.length ? inScope : agentsInScope(sessions, scope)
    const key = JSON.stringify([scopeHost, scopeSocket, scope ? scopeRowKey(scope) : null])
    if (found.length) {
      lastAgents.current = { key, agents: found }
      return found
    }
    return lastAgents.current?.key === key ? lastAgents.current.agents : found
  }, [freshAgents, sessions, sessionName, scope, scopeHost, scopeSocket])

  const scopeEvents = useMemo<ViewerEvent[]>(() => eventsInScope(scopedBranch?.events ?? [], agents), [scopedBranch, agents])
  const scopeAllEvents = useMemo<ViewerEvent[]>(() => eventsInScope(scopedAll?.events ?? [], agents), [scopedAll, agents])
  const scopeOptimistic = useMemo(() => optimisticInScope(optimistic, agents), [optimistic, agents])

  // An optimistic prompt and its transcript echo are one row. Replacing the optimistic message
  // during render (not in an effect afterwards) avoids a frame with two bubbles, and the echo
  // keeps the optimistic key so React updates the row instead of unmounting it.
  const echoView = useMemo(() => matchEchoes(scopeEvents, scopeOptimistic), [scopeEvents, scopeOptimistic])

  // The specialist lifecycle rows of this scope, read from the same payload as the events
  // (docs/design/specialist-events.md §6: no extra request). A payload from another session is
  // ignored, like the events above it.
  const specialistRows = useMemo(
    () => (scopedBranch?.specialists ?? []).filter(row => agents.some(agent => agent.paneId === row.paneId)),
    [scopedBranch, agents],
  )

  // One timeline for the thread, its presence line and the delivery rows. ChannelView must not
  // rebuild it during an unchanged poll. Specialist rows join at their own timestamps (§5).
  const timeline = useMemo(
    () => specialistTimeline(externalSystemTimeline(channelTimeline(scopeEvents, echoView.visible, echoView.keys), agents, scopeEvents, specialistRows), specialistRows),
    [scopeEvents, echoView, specialistRows, agents],
  )

  // The composer addresses one agent of the scope: the one picked, else the pane itself or the
  // most recently active agent of the window or session.
  const target = useMemo(
    () => agents.find((agent) => agent.id === targetPaneId) ?? defaultTarget(agents, scope),
    [agents, targetPaneId, scope],
  )
  const readOnly = target !== null && (!controlReady || !localKeys.has(paneOnServer(target, target.paneId)))
  const label = useMemo(() => describeScope(scope, agents), [scope, agents])
  // Target first, then the current scope and locally writable fleet. Resolve against live
  // discovery so a stale scope snapshot cannot authorize a different pane.
  const requestAgents = useMemo(() => {
    const live = new Map([...agents, ...localAgents].map((agent) => [agentInstanceKey(agent), agent]))
    const candidates = [...(target ? [target] : []), ...agents, ...(!readOnly && controlReady ? localAgents : [])]
    return [...new Set(candidates.map(agentInstanceKey))].map((key) => live.get(key)!).filter(Boolean)
  }, [agents, localAgents, target, readOnly, controlReady])
  const trail = useMemo(() => scopeTrail(scope, agents), [scope, agents])
  // The focus lock is independent of panel presentation. Host + socket are part of the key.
  const selectedActivationAgent = useMemo(() => {
    if (!activationView) return null
    const location = activationView.location
    const owner = location && liveSessions.find(s => s.name === location.session && s.host === location.host && s.tmuxServer === location.tmuxServer && s.serverId === location.serverId && s.generation === location.generation)
      ?.agents.find(a => a.paneId === activationView.paneId)
    const activation = owner?.specialists?.find(a => a.id === activationView.id)
    return owner && activation ? { owner, activation } : null
  }, [activationView, liveSessions])
  const scopeIdentity = (s: Scope | null) => s ? JSON.stringify([s.host, s.tmuxServer, scopeRowKey(s)]) : "none"
  const specialistFocus = !lockedInspector && selectedActivationAgent ? { activation: selectedActivationAgent.activation, dispatcher: selectedActivationAgent.owner.name } : null
  const inspectorFocus = lockedInspector?.scope ?? scope
  const liveFocusKey = scopeIdentity(scope)
  const inspectorFocusKey = specialistFocus ? JSON.stringify([liveFocusKey, activationView?.key]) : scopeIdentity(inspectorFocus)
  const inspectorDetached = !!lockedInspector && inspectorFocusKey !== liveFocusKey
  const inspectorAgents = useMemo(() => {
    if (lockedInspector && inspectorDetached) {
      const live = agentsInScope(liveSessions, lockedInspector.scope)
      const keys = new Set(lockedInspector.agents.map(a => JSON.stringify([agentInstanceKey(a), a.panePid])))
      return live.filter(a => keys.has(JSON.stringify([agentInstanceKey(a), a.panePid])))
    }
    if (activationView && !lockedInspector) {
      if (!selectedActivationAgent) return []
      const { owner, activation } = selectedActivationAgent
      // An activation is not a second pane: use its own work association, never the dispatcher's issue.
      return [{ ...owner, name: activation.specialist, issue: activation.work, issueNow: activation.issueNow, specialists: [activation], systemEvents: [] }]
    }
    return agents
  }, [lockedInspector, inspectorDetached, agents, liveSessions, activationView, selectedActivationAgent])
  const inspectorTimeline = lockedInspector && inspectorDetached ? (inspectorAgents.length ? lockedInspector.timeline : []) : activationView && !lockedInspector ? [] : timeline
  const inspectorLabel = specialistFocus ? `${specialistFocus.dispatcher} / ${specialistFocus.activation.specialist}` :
    inspectorFocus ? scopeTrail(inspectorFocus, inspectorAgents).map(c => c.label).join(" / ") : ""
  const inspectorTarget = inspectorSelection?.key === inspectorFocusKey ? inspectorSelection.ref : null
  const inspectorEnabled = !!scope && !graphOpen && !chainOpen && !draft
  const toggleInspector = useCallback(() => {
    changeInspectorMode(inspectorMode === "collapsed" ? inspectorLastMode : "collapsed")
  }, [changeInspectorMode, inspectorMode, inspectorLastMode])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "i") return
      if (!inspectorEnabled || isShortcutSuppressed(event.target)) return
      event.preventDefault()
      toggleInspector()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [inspectorEnabled, toggleInspector])
  const inspectReference = useCallback((ref: InspectorRef) => {
    setInspectorSelection({ key: inspectorFocusKey, ref })
    if (inspectorMode === "collapsed") changeInspectorMode(inspectorLastMode)
  }, [inspectorFocusKey, inspectorMode, changeInspectorMode, inspectorLastMode])
  useEffect(() => {
    if (lockedInspector && !inspectorDetached && !activationView && (lockedInspector.timeline !== timeline || lockedInspector.agents !== agents))
      setLockedInspector(current => current ? { ...current, timeline, agents } : null)
  }, [lockedInspector, inspectorDetached, timeline, agents, activationView])
  const toggleInspectorLock = () => {
    if (lockedInspector) { setLockedInspector(null); setInspectorSelection(null) }
    else if (scope && !activationView) setLockedInspector({ scope, agents, timeline })
  }

  // The running agents of the scope, shown by the presence line above the composer (XTRM-1035).
  const presence = useMemo(
    () => splitPresence(timeline, agents).presence,
    [timeline, agents],
  )
  const specialistEntries = useMemo(() => specialistPresence(agents), [agents])
  const activationLocation = useMemo(() => scopedBranch ? {
    session: scopedBranch.session,
    host: scopedBranch.host,
    tmuxServer: scopedBranch.tmuxServer,
    serverId: scopedBranch.serverId,
    generation: scopedBranch.generation,
  } : undefined, [scopedBranch])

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
      if (!controlReady) return
      const here = localAgents[0]
      setDraft(newDraft(placement, prefs, here?.worktree || here?.cwd || ""))
      if (shell.narrow) shell.setOpen(false)
    },
    [prefs, shell, localAgents, controlReady],
  )

  // The shortcut reads the scope through a ref: a key pressed right after a click must see that click's
  // scope, not the one the listener was bound with.
  const scopeRef = useRef(scope)
  scopeRef.current = readOnly ? null : scope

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

  // Ctrl+Alt+C opens the chain runs, the graph's own gesture (XTRM-1289): the two full-page views
  // share one shape, so one gesture opens each.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "KeyC" || !event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable=true]")) return
      event.preventDefault()
      urlMode.current = "push"
      setChainView((current) => (current.requested ? { requested: false, run: null, step: null } : { requested: true, run: null, step: null }))
      setGraphOpen(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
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
    if (localAgents.some((agent) => agent.paneId === pendingRow.paneId)) {
      setPendingRow(null)
      return
    }
    const id = window.setTimeout(() => {
      setPendingRow(null)
      setNotice(`${pendingRow.paneId} is still starting; check its session in tmux`)
    }, Math.max(0, 30_000 - (Date.now() - pendingRow.at)))
    return () => window.clearTimeout(id)
  }, [pendingRow, localAgents])

  // --- Move (XTRM-1166, design note §5.5): no confirmation, an Undo toast, and the selection follows. ---

  async function runMove(request: MoveRequest, to: string, undoing = false) {
    if (!controlReady) return
    const agent = "paneId" in request ? localAgents.find((candidate) => candidate.paneId === request.paneId) : undefined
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
    if (!controlReady || !localKeys.has(paneOnServer(agent, agent.paneId))) throw new Error("This connection is read-only.")
    const message: OptimisticMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      paneId: agent.id,
      key: agentInstanceKey(agent),
      agentName: agent.name,
      text,
      at: Date.now(),
      status: "sending",
    }
    setOptimistic((previous) => [...previous, message])
    // A send is an explicit request for the newest row; the scroller keeps it pinned until a gesture.
    sendScrollRef.current?.requestSendScroll()
    try {
      await sendPrompt(agent.paneId, text, expectedPane(agent))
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
    if (!controlReady || !localKeys.has(paneOnServer(agent, agent.paneId))) throw new Error("This connection is read-only.")
    await stopAgent(agent.paneId, expectedPane(agent))
  }

  const presenceLine = (
    /* One host reads exactly as it did before two hosts existed: the Place row names the host only
        when the branch is another machine (design 3.1, PR #551 review 9). */
    <PresenceLine
      entries={presence}
      specialists={specialistEntries}
      location={activationLocation}
      onOpenActivation={openActivation}
      session={scopedBranch?.session ?? sessionName ?? ""}
      host={placeHost(scopedBranch?.host, localHostId)}
      onMessage={messageAgent}
      onOpenPane={(agent) => select(scopeForAgent(agent))}
    />
  )

  const operatorRequests = (
    <OperatorRequests
      agents={requestAgents}
      canAnswer={(agent) => !readOnly && controlReady && localKeys.has(paneOnServer(agent, agent.paneId)) && !!expectedPane(agent) && agent.operatorRequest?.kind === "permission"}
      onOpen={(agent) => select(scopeForAgent(agent))}
      onAnswer={async (agent, action) => {
        const expected = expectedPane(agent)
        const request = agent.operatorRequest
        if (readOnly || !controlReady || !localKeys.has(paneOnServer(agent, agent.paneId)) || !expected || request?.kind !== "permission") throw new Error("This request is read-only or no longer verified.")
        const answer = await answerPermission(agent.paneId, action, request.id, expected)
        reloadSessions.current()
        const settle = answer.cleared ? 2 : 5
        for (let step = 1; step <= settle; step += 1) window.setTimeout(() => reloadSessions.current(), 250 * step)
      }}
    />
  )

  return (
    <ConsoleShell
      layout={shell}
      sidebar={
        <Sidebar
          sessions={liveSessions}
          localHostId={localHostId}
          controlReady={controlReady}
          scope={scope}
          onSelect={(next) => {
            select(next)
            if (shell.narrow) shell.setOpen(false)
          }}
          onCollapse={() => shell.setOpen(false)}
          activationKey={activationView?.key ?? null}
          onSelectActivation={openActivation}
          onActivationControl={(action) => void runActivationControl(action)}
          onNewThread={controlReady ? openDraft : undefined}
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
      {chainOpen ? (
        <Suspense fallback={<div data-testid="chain-loading" className="flex-1" />}>
          <ChainView
            initialRun={chainView.run}
            initialStep={chainView.step}
            // Opening a run or a step is a history step, like opening the graph (design note §4.1).
            onSelect={(_stateDir, chainRunId) => {
              urlMode.current = "push"
              setChainView((current) => ({ requested: true, run: chainRunId, step: current.run === chainRunId ? current.step : null }))
            }}
            onStep={(stepId) => {
              urlMode.current = "push"
              setChainView((current) => ({ ...current, step: stepId }))
            }}
            onClose={() => {
              urlMode.current = "push"
              setChainView({ requested: false, run: null, step: null })
            }}
          />
        </Suspense>
      ) : null}

      {graphOpen && !chainOpen ? (
        <Suspense fallback={<div data-testid="graph-loading" className="flex-1" />}>
          <AgentGraphView
            sessions={liveSessions}
            localHostId={localHostId}
            parentPanes={parentPanes}
            currentPaneId={scope?.kind === "pane" && agents[0] ? paneOnServer(agents[0], scope.paneId) : null}
            narrow={shell.narrow}
            sidebarOpen={shell.open}
            theme={theme}
            onOpen={(agent) => {
              urlMode.current = "push"
              setGraphOpen(false)
              select(scopeForAgent(agent))
            }}
            onClose={closeGraph}
            onOpenSidebar={() => shell.setOpen(true)}
            onToggleTheme={() => setTheme((value) => (value === "dark" ? "light" : "dark"))}
          />
        </Suspense>
      ) : null}

      {chainOpen || graphOpen ? null : <ViewerHeader
        trail={trail}
        role={label?.role ?? null}
        onScopeSelect={select}
        view={view}
        onViewChange={setView}
        sidebarOpen={shell.open}
        onOpenSidebar={() => shell.setOpen(true)}
        onNewThread={controlReady ? () => openDraft(defaultPlacement(readOnly ? null : scope)) : undefined}
        inspector={inspectorEnabled ? { expanded: inspectorMode !== "collapsed", onToggle: toggleInspector } : undefined}
      />}

      {transport.notice ? (
        <div role="status" data-testid="transport-notice" className="shrink-0 border-b border-line px-3 py-1.5 text-xs text-ink-muted">
          {transport.notice}
        </div>
      ) : null}

      {closing ? (
        <Suspense fallback={null}>
          <CloseThreadDialog
            paneId={closing}
            // The live agent from the sessions poll: its state turns the actions off while it works (F10).
            agent={localAgents.find((agent) => agent.paneId === closing) ?? null}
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

      {chainOpen || graphOpen ? null : <div className="thread-inspector-frame" data-thread-inspector-frame="">
      <div className="thread-inspector-chat">
      {draft ? (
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
        <ActivationView
          key={JSON.stringify([activationView.key, activationView.location?.serverId])}
          paneId={activationView.paneId}
          activationId={activationView.id}
          dispatcherLabel={activationView.dispatcherLabel}
          location={activationView.location}
          readOnly={activationView.readOnly || !controlReady}
          onBack={() => setActivationView(null)}
        />
      ) : !sessionName ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="text-sm text-ink-muted">
            {unavailableServer === null
              ? discoveryError ?? "Looking for tmux sessions…"
              : unavailableServer ? `No available thread on ${unavailableServer}.` : "The link needs a host or socket name."}
          </div>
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
        <ChatComposerLayout
          overlayEnabled={view === "channel" && !readOnly}
          footer={
            readOnly ? (
              <ComposerDockRegion>
                <ComposerDock>
                  {presenceLine}
                  {operatorRequests}
                </ComposerDock>
                <p data-testid="thread-readonly" className="shrink-0 px-3 py-2 text-center text-xs text-ink-muted">This connection is read-only.</p>
              </ComposerDockRegion>
            ) : (
              <Composer
                dockTop={
                  <>
                    {presenceLine}
                    {operatorRequests}
                  </>
                }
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
            )
                    }
        >
          <div className="min-h-0 flex-1">
            <MessageScrollerProvider threadKey={scrollerKey}>
              <MessageScrollerApi onReady={(api) => (sendScrollRef.current = api)} />
              <MessageScroller>
                <MessageScrollerViewport>
                  <MessageScrollerContent
                    className={
                      view === "channel"
                        ? "xtrm-lane-padded relative mx-auto w-full gap-3.5 px-3 pt-5 pb-8 sm:px-12"
                        : "mx-auto w-full max-w-5xl gap-3 px-4 pt-0 pb-8 sm:px-5"
                    }
                  >
                    {view === "channel" ? (
                      scopedBranch ? (
                        <DetailIdentity.Provider value={scopedBranch}>
                          <ChannelView
                            timeline={timeline}
                            agents={agents}
                            session={scopedBranch.session}
                            readKey={threadReadKey(scopedBranch.serverId, scopeKey, scopedBranch.host, scopedBranch.generation)}
                            legacyReadKeys={!readOnly && (scopedBranch.host === undefined || scopedBranch.host === localHostId) ? [
                              ...(scopedBranch.host === undefined ? [] : [threadReadKey(scopedBranch.serverId, scopeKey, undefined, scopedBranch.generation)]),
                              ...legacyThreadReadKeys(scopedBranch.serverId, scopeKey, scopedBranch.host, scopedBranch.generation),
                              scope ? scopeRowKey(scope) : scopedBranch.session,
                              `${scopedBranch.session}:${agents
                                .map((agent) => agent.id)
                                .sort()
                                .join(",")}`,
                            ] : []}
                            onDismissOptimistic={dismissOptimistic}
                            hasEarlier={scopedBranch.hasEarlier}
                            earlierTurns={scopedBranch.earlierTurns}
                            unreadableEarlier={scopedBranch.unreadableEarlier}
                            skipped={scopedBranch.skipped}
                            earlierLoading={earlierLoading}
                            onLoadEarlier={() => void loadEarlier()}
                            onReply={replyToAgent}
                            onInspectReference={inspectReference}
                            onOpenActivation={(paneId, id) => {
                              const agent = agents.find((agent) => agent.paneId === paneId)
                              if (agent) openActivation(agent, id)
                            }}
                          />
                        </DetailIdentity.Provider>
                      ) : (
                        <div data-testid="thread-loading" className="py-20 text-center text-xs text-ink-muted">Loading thread…</div>
                      )
                    ) : scopedAll ? (
                      <Suspense fallback={<div className="py-20 text-center text-xs text-ink-muted">Loading events…</div>}>
                        <DetailIdentity.Provider value={scopedAll}>
                          <AllEventsView
                            key={scopeKey}
                            events={scopeAllEvents}
                            agents={agents}
                            session={scopedAll.session}
                            hasEarlier={scopedAll.hasEarlier}
                            earlierTurns={scopedAll.earlierTurns}
                            unreadableEarlier={scopedAll.unreadableEarlier}
                            skipped={scopedAll.skipped}
                            earlierLoading={earlierLoading}
                            onLoadEarlier={() => void loadEarlier()}
                            onInspectReference={inspectReference}
                          />
                        </DetailIdentity.Provider>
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
        </ChatComposerLayout>
      )}
      </div>
      {inspectorEnabled && <InspectorDock
        mode={inspectorMode} onMode={changeInspectorMode} onOpen={openInspector} locked={!!lockedInspector} onLock={toggleInspectorLock}
        agents={inspectorAgents} timeline={inspectorTimeline} scopeLabel={inspectorLabel} scopeKey={inspectorFocusKey}
        localHost={localHostId} target={inspectorTarget} onInspect={inspectReference} onBack={() => setInspectorSelection(null)} width={inspectorWidth} onWidthChange={setInspectorWidth}
        detached={inspectorDetached} specialistFocus={specialistFocus}
        onOpenActivation={(agent, id) => { setInspectorSelection(null); openActivation(agent, id) }}
      />}
      </div>}
    </ConsoleShell>
  )
}

