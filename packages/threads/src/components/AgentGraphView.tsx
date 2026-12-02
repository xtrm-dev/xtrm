import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"

import { StatusDot } from "@/components/StatusDot"
import { RoleLabel } from "@/components/sidebar/SessionTree"
import { buildAgentGraph, edgeTo, ghostNameText, treeSessions, type AgentGraph, type GraphEdge, type GraphNode } from "@/lib/agent-graph"
import { GHOST_H, NODE_H, NODE_W, edgePath, layoutForest, outlineOrder, type Placed } from "@/lib/graph-layout"
import { hostGlyph, hostLabel } from "@/lib/host-glyph"
import { STATUS_WORD } from "@/lib/status-dot"
import { readStored, writeStored } from "@/lib/storage"
import { cn } from "@/lib/utils"
import type { ParentPane, ViewerAgent, ViewerSession } from "@/shared/types"
import { Icon } from "@/shell/icon"
import { IconButton } from "@/shell/IconButton"
import { modShortcut } from "@/shell/layout"

/**
 * The agent graph (XTRM-1181, design note docs/design/xtrm-1181-agent-graph.md §4): who dispatched whom,
 * drawn from the sessions App already polls. Read-only. Desktop draws a layered forest on a scrolling
 * canvas; the phone draws the same forest as an indented outline. A lazy chunk (App.tsx), with no
 * layout library.
 */

const PROVIDER_LABEL = { pi: "Pi", claude: "Claude" } as const
const UNLINKED_KEY = "threads-graph-unlinked"

function readShowUnlinked(): boolean {
  return readStored(UNLINKED_KEY) !== "0"
}

/** Ancestors and children of a node: what lights up on hover. */
function lineageOf(graph: AgentGraph, id: string): Set<string> {
  const lit = new Set([id, ...(graph.children.get(id) ?? [])])
  let at = edgeTo(graph, id)?.from
  while (at && !lit.has(at)) {
    lit.add(at)
    at = edgeTo(graph, at)?.from
  }
  return lit
}

function nodeName(graph: AgentGraph, id: string): string {
  const node = graph.nodes.get(id)
  if (!node) return id
  return node.kind === "agent" ? node.agent.name : node.paneId
}

/** The evidence lines for a node's tooltip (§4.4): each option, and whether the signals agree. */
function evidence(graph: AgentGraph, node: GraphNode): { head: string; rows: [string, ReactNode][] } {
  if (node.kind === "ghost") {
    return node.reason === "shell"
      ? { head: `${node.paneId} · ${node.shell?.command ?? "shell"}`, rows: [["pane", `${node.shell?.session} › ${node.shell?.windowName}, runs no agent`]] }
      : { head: `${node.paneId} · parent gone`, rows: [["pane", "no live pane has this id"], ["dispatcher", ghostNameText(node)] as [string, ReactNode]] }
  }
  const agent = node.agent
  const edge = edgeTo(graph, node.id)
  const rows: [string, ReactNode][] = []
  const cut = graph.cycles.get(node.id)
  if (edge) {
    const parentName = nodeName(graph, edge.from)
    const parentNode = graph.nodes.get(edge.from)
    const parentPane = parentNode?.kind === "agent" ? parentNode.agent.paneId : parentNode?.paneId
    if (edge.state === "name") {
      rows.push(["link", <span className="text-note">inferred: no live parent pane</span>])
      rows.push(["@agent_dispatcher", <><span className="font-mono">{agent.dispatcher}</span> held only by {parentPane}</>])
      if (agent.parentPane) rows.push(["@agent_parent_pane", <><span className="font-mono">{agent.parentPane}</span> not live</>])
    } else {
      rows.push(["@agent_parent_pane", <><span className="font-mono">{agent.parentPane}</span> {edge.state === "gone" ? <span className="text-note">gone</span> : edge.state === "shell" ? "no agent" : <span className="text-success-ink">live pane</span>}</>])
      rows.push(["@agent_dispatcher", dispatcherRow(agent, edge, parentNode)])
    }
    return { head: `${parentName} → ${agent.name}`, rows: withIssue(rows, agent) }
  }
  if (cut) {
    rows.push(["cycle", <span className="text-note">parent {agent.parentPane} dropped to break a loop</span>])
  } else {
    rows.push(["link", "not dispatched by an agent"])
    if (agent.dispatcher) rows.push(["@agent_dispatcher", <><span className="font-mono">{agent.dispatcher}</span> matches no single live pane</>])
  }
  return { head: agent.name, rows: withIssue(rows, agent) }
}

function dispatcherRow(agent: ViewerAgent, edge: GraphEdge, parent: GraphNode | undefined): ReactNode {
  if (!agent.dispatcher) return <span className="text-ink-faint">not set</span>
  if (edge.state === "agree") return <><span className="font-mono">{agent.dispatcher}</span> <span className="text-success-ink">= parent's holder</span></>
  if (edge.differs && parent?.kind === "agent")
    return <><span className="font-mono">{agent.dispatcher}</span> <span className="text-note">differs: parent holds {parent.agent.holder ?? "nothing"}</span></>
  return <span className="font-mono">{agent.dispatcher}</span>
}

function withIssue(rows: [string, ReactNode][], agent: ViewerAgent): [string, ReactNode][] {
  return agent.issue ? [...rows, ["issue", <span className="font-mono">{agent.issue}</span>]] : rows
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="shrink-0 rounded bg-note/10 px-1 text-2xs text-note">{children}</span>
}

function NodeCard({
  graph,
  node,
  current,
  localHostId,
  dim,
  hot,
  focused,
  level,
  onOpen,
  onHover,
  onFocusNode,
  onKeyDown,
  className,
  style,
}: {
  graph: AgentGraph
  node: GraphNode
  current: boolean
  localHostId: string | null
  dim: boolean
  hot: boolean
  focused: boolean
  level: number
  onOpen: (agent: ViewerAgent) => void
  onHover: (id: string | null) => void
  onFocusNode: (id: string) => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, id: string) => void
  className?: string
  style?: React.CSSProperties
}) {
  const common = {
    role: "treeitem",
    "aria-level": level,
    tabIndex: focused ? 0 : -1,
    "data-node": node.id,
    "data-pane-id": node.kind === "agent" ? node.agent.paneId : node.paneId,
    onPointerEnter: () => onHover(node.id),
    onPointerLeave: () => onHover(null),
    onFocus: () => onFocusNode(node.id),
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => onKeyDown(event, node.id),
    style,
  } as const
  if (node.kind === "ghost") {
    const shell = node.reason === "shell"
    return (
      <div
        {...common}
        data-ghost={node.reason}
        aria-label={shell ? `Pane ${node.paneId}, ${node.shell?.command}, no agent` : `Pane ${node.paneId}, parent gone`}
        className={cn(
          "flex flex-col justify-center gap-0.5 rounded-lg border border-dashed border-border px-3 outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
          dim && "opacity-35",
          className,
        )}
      >
        <span className="truncate text-sm text-ink-muted">
          <span className="font-mono">{node.paneId}</span> · {shell ? node.shell?.command || "shell" : "parent gone"}
        </span>
        <span className="truncate text-xs text-ink-faint" title={shell ? undefined : `dispatcher: ${ghostNameText(node)}`}>
          {shell ? (
            <>{node.shell?.session} › {node.shell?.windowName}, runs no agent</>
          ) : (
            ghostNameText(node)
          )}
        </span>
      </div>
    )
  }
  const agent = node.agent
  const edge = edgeTo(graph, node.id)
  const cut = graph.cycles.get(node.id)
  return (
    <div
      {...common}
      aria-current={current ? "page" : undefined}
      aria-label={`${agent.name}, ${STATUS_WORD[agent.status]}`}
      onClick={() => onOpen(agent)}
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onOpen(agent)
        }
      }}
      className={cn(
        "flex cursor-pointer flex-col gap-px rounded-lg bg-surface pt-[7px] pr-2.5 pl-3 shadow-[0_0_0_1px_var(--x-border-muted)] outline-none transition-[opacity,box-shadow] hover:bg-raised hover:shadow-[0_0_0_1px_var(--x-border)] focus-visible:ring-2 focus-visible:ring-accent/50",
        current && "shadow-[0_0_0_1.5px_var(--x-accent)] hover:shadow-[0_0_0_1.5px_var(--x-accent)]",
        hot && !current && "shadow-[0_0_0_1px_var(--x-border)]",
        dim && "opacity-35",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <StatusDot status={agent.status} className="size-[7px]" />
        <span className="min-w-0 flex-1 truncate text-sm text-ink">{agent.name}</span>
        <span className="flex shrink-0 text-ink-faint" title={hostLabel(agent.host, localHostId)} aria-hidden>
          <Icon name={hostGlyph(agent.host, localHostId)} size="micro" />
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-ink-muted">
        <RoleLabel role={agent.role} />
        <span className="shrink-0">{PROVIDER_LABEL[agent.provider]}</span>
        {agent.issue ? <span className="shrink-0 font-mono">{agent.issue}</span> : null}
        {agent.repo ? (
          <span className="flex min-w-0 items-center gap-0.5">
            <Icon name="folder" size="micro" className="shrink-0" />
            <span className="min-w-0 truncate">{agent.repo}</span>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 gap-1.5 overflow-hidden text-xs whitespace-nowrap text-ink-faint">
        <span className="shrink-0">
          {agent.tmuxSession} › {agent.windowName || agent.windowIndex}
        </span>
        {agent.branch ? <span className="min-w-0 truncate font-mono">{agent.branch}</span> : null}
        {/* Badges sit at the end of line 3, so the name on line 1 keeps its width; the branch truncates first. */}
        {edge?.differs || cut || edge?.state === "name" ? (
          <span className="ml-auto flex shrink-0 gap-1">
            {edge?.differs ? <Badge>dispatcher differs</Badge> : null}
            {cut ? <Badge>cycle · parent {agent.parentPane}</Badge> : null}
            {edge?.state === "name" ? <Badge>inferred</Badge> : null}
          </span>
        ) : null}
      </div>
    </div>
  )
}

function Chip({ on, onClick, children, testId }: { on: boolean; onClick: () => void; children: ReactNode; testId?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
        on ? "bg-pressed text-ink" : "text-ink-muted shadow-[inset_0_0_0_1px_var(--x-border-muted)] hover:text-ink",
      )}
    >
      {children}
    </button>
  )
}

const EDGE_DASH: Record<GraphEdge["state"], string | undefined> = {
  agree: undefined,
  pane: "5 4",
  shell: "5 4",
  gone: "5 4",
  name: "1.5 4",
}

export function AgentGraphView({
  sessions,
  localHostId,
  parentPanes,
  currentPaneId,
  narrow,
  sidebarOpen,
  theme,
  onOpen,
  onClose,
  onOpenSidebar,
  onToggleTheme,
}: {
  sessions: ViewerSession[]
  localHostId: string | null
  parentPanes: Record<string, ParentPane>
  currentPaneId: string | null
  narrow: boolean
  sidebarOpen: boolean
  theme: "light" | "dark"
  onOpen: (agent: ViewerAgent) => void
  onClose: () => void
  onOpenSidebar: () => void
  onToggleTheme: () => void
}) {
  const agents = useMemo(() => sessions.flatMap((session) => session.agents), [sessions])
  const graph = useMemo(() => buildAgentGraph(agents, parentPanes), [agents, parentPanes])
  const sessionNames = useMemo(() => [...new Set(agents.map((agent) => agent.tmuxSession))].sort(), [agents])
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [showUnlinked, setShowUnlinked] = useState(readShowUnlinked)
  const [hover, setHover] = useState<string | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)

  // A picked session that vanished stops filtering; "All sessions" is the empty set.
  const active = useMemo(() => new Set([...picked].filter((name) => sessionNames.includes(name))), [picked, sessionNames])
  const roots = useMemo(
    () => graph.roots.filter((root) => !active.size || [...treeSessions(graph, root)].some((name) => active.has(name))),
    [graph, active],
  )
  const unlinked = useMemo(() => {
    if (!showUnlinked) return []
    return graph.unlinked.filter((id) => {
      const node = graph.nodes.get(id)
      return !active.size || (node?.kind === "agent" && active.has(node.agent.tmuxSession))
    })
  }, [graph, active, showUnlinked])

  const layout = useMemo(() => layoutForest(graph, roots), [graph, roots])
  const order = useMemo(
    () => [...outlineOrder(graph, roots), ...unlinked.map((id) => ({ id, depth: 0 }))],
    [graph, roots, unlinked],
  )
  const focusId = focus && order.some((row) => row.id === focus) ? focus : (order.find((row) => row.id === currentPaneId)?.id ?? order[0]?.id ?? null)
  const lit = hover ? lineageOf(graph, hover) : null

  useEffect(() => {
    writeStored(UNLINKED_KEY, showUnlinked ? "1" : "0")
  }, [showUnlinked])

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      // A dialog or menu open above the graph owns its own Escape.
      if (document.querySelector('[role="dialog"], [role="menu"]')) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  function move(id: string) {
    setFocus(id)
    treeRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`)?.focus()
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>, id: string) {
    const index = order.findIndex((row) => row.id === id)
    if (index < 0) return
    let next: string | undefined
    if (event.key === "ArrowDown") next = order[index + 1]?.id
    else if (event.key === "ArrowUp") next = order[index - 1]?.id
    else if (event.key === "Home") next = order[0]?.id
    else if (event.key === "End") next = order[order.length - 1]?.id
    else if (event.key === "ArrowLeft") next = edgeTo(graph, id)?.from
    else if (event.key === "ArrowRight") next = graph.children.get(id)?.[0]
    else return
    event.preventDefault()
    if (next) move(next)
  }

  const card = (id: string, level: number, className?: string, style?: React.CSSProperties) => {
    const node = graph.nodes.get(id)
    if (!node) return null
    return (
      <NodeCard
        key={id}
        graph={graph}
        node={node}
        current={id === currentPaneId}
        localHostId={localHostId}
        dim={!!lit && !lit.has(id)}
        hot={!!lit && lit.has(id)}
        focused={id === focusId}
        level={level}
        onOpen={onOpen}
        onHover={setHover}
        onFocusNode={setFocus}
        onKeyDown={onKeyDown}
        className={className}
        style={style}
      />
    )
  }

  const tipFor = !narrow ? (hover ?? null) : null
  const tipPlace = tipFor ? layout.placed.get(tipFor) : undefined
  const tipNode = tipFor ? graph.nodes.get(tipFor) : undefined

  const empty = !roots.length

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-graph">
      <header className="flex h-11 shrink-0 items-center gap-3 px-3 sm:px-4" data-testid="top-bar">
        {sidebarOpen ? null : (
          <IconButton data-testid="sidebar-reopen" icon="sidebar" label="Open sidebar" shortcut={modShortcut("B")} aria-expanded={false} onClick={onOpenSidebar} />
        )}
        <h1 className="truncate text-sm font-medium text-ink" data-testid="scope-title">
          Agent graph
        </h1>
        <span className="hidden truncate text-xs text-ink-faint sm:inline">read-only · updates with the sidebar</span>
        <div className="ml-auto flex items-center gap-2">
          <IconButton icon={theme === "dark" ? "sun" : "moon"} label={theme === "dark" ? "Light theme" : "Dark theme"} aria-pressed={theme === "dark"} onClick={onToggleTheme} />
          <IconButton data-testid="graph-close" icon="close" label="Close graph" shortcut="Esc" onClick={onClose} />
        </div>
      </header>

      <div className="flex h-10 shrink-0 items-center gap-2 overflow-x-auto px-3 sm:px-4" data-testid="graph-filters">
        {sessionNames.length > 1 ? (
          <>
            <Chip on={!active.size} onClick={() => setPicked(new Set())}>
              All sessions
            </Chip>
            {sessionNames.map((name) => (
              <Chip
                key={name}
                on={active.has(name)}
                testId={`graph-session-${name}`}
                onClick={() =>
                  setPicked((current) => {
                    const next = new Set([...current].filter((entry) => sessionNames.includes(entry)))
                    if (next.has(name)) next.delete(name)
                    else next.add(name)
                    return next
                  })
                }
              >
                {name}
              </Chip>
            ))}
          </>
        ) : sessionNames.length === 1 ? (
          <Chip on onClick={() => undefined}>
            {sessionNames[0]}
          </Chip>
        ) : null}
        <Chip on={showUnlinked} testId="graph-unlinked-toggle" onClick={() => setShowUnlinked((value) => !value)}>
          Show unlinked
        </Chip>
        {narrow ? null : (
          <span className="ml-auto hidden shrink-0 items-center gap-3 text-xs text-ink-faint lg:flex" aria-hidden>
            <LegendLine dash={undefined}>pane and dispatcher agree</LegendLine>
            <LegendLine dash="5 4">pane only</LegendLine>
            <LegendLine dash="1.5 4">dispatcher name only (inferred)</LegendLine>
          </span>
        )}
      </div>

      <div ref={treeRef} role="tree" aria-label="Agent graph" className="thin-scrollbar relative min-h-0 flex-1 overflow-auto">
        {empty ? (
          <div data-testid="graph-empty" className="px-6 pt-10 pb-6 text-center">
            <h3 className="text-sm font-medium text-ink">No agent dispatched another{active.size ? " in these sessions" : " on this server"}</h3>
            <p className="mx-auto mt-1 max-w-[52ch] text-sm text-ink-muted">
              An agent started with <span className="font-mono">xt pi</span> or <span className="font-mono">xt claude</span> from another agent's pane
              is drawn under that agent. Agents the operator started are listed under Not dispatched by an agent.
            </p>
          </div>
        ) : narrow ? (
          <div className="px-3 pt-1" data-testid="graph-outline">
            {outlineOrder(graph, roots).map((row) => {
              const edge = edgeTo(graph, row.id)
              return (
                <div key={row.id} className="relative mb-2" style={{ marginLeft: row.depth * 16 }}>
                  {row.depth ? (
                    <span
                      aria-hidden
                      data-edge={edge?.state}
                      className={cn(
                        "absolute -top-2 -left-3 h-10 w-3 rounded-bl-md border-b-[1.5px] border-l-[1.5px] border-ink-muted/75",
                        edge?.state === "name" ? "border-dotted" : edge?.state !== "agree" ? "border-dashed" : undefined,
                      )}
                    />
                  ) : null}
                  {card(row.id, row.depth + 1, graph.nodes.get(row.id)?.kind === "ghost" ? "h-11" : "h-16")}
                </div>
              )
            })}
          </div>
        ) : (
          <div className="relative" style={{ width: layout.width + 48, height: layout.height + 40 }} data-testid="graph-canvas">
            <svg aria-hidden className="pointer-events-none absolute top-5 left-6 overflow-visible" width={layout.width} height={layout.height}>
              {graph.edges.map((edge) => {
                const from = layout.placed.get(edge.from)
                const to = layout.placed.get(edge.to)
                if (!from || !to) return null
                const hotEdge = !!lit && lit.has(edge.from) && lit.has(edge.to)
                return (
                  <path
                    key={`${edge.from}>${edge.to}`}
                    data-edge={edge.state}
                    data-from={edge.from}
                    data-to={edge.to}
                    d={edgePath(from, to)}
                    fill="none"
                    strokeWidth={edge.state === "name" ? 2 : 1.5}
                    strokeLinecap="round"
                    strokeDasharray={EDGE_DASH[edge.state]}
                    className={cn("stroke-ink-muted/75 transition-opacity", hotEdge && "stroke-accent", lit && !hotEdge && "opacity-25")}
                  />
                )
              })}
            </svg>
            {[...layout.placed.values()].map((place: Placed) =>
              card(place.id, place.depth + 1, "absolute", {
                left: 24 + place.x,
                top: 20 + place.y,
                width: NODE_W,
                height: place.height === GHOST_H ? GHOST_H : NODE_H,
              }),
            )}
            {tipNode && tipPlace ? <EvidenceTip graph={graph} node={tipNode} left={24 + tipPlace.x + NODE_W + 12} top={20 + tipPlace.y} /> : null}
          </div>
        )}

        {unlinked.length ? (
          <section className={cn("pb-8", narrow ? "px-3" : "px-6")} data-testid="graph-unlinked" aria-label="Not dispatched by an agent">
            <div className="mb-2 flex items-center gap-2 pt-2 text-xs text-ink-faint">
              <span>Not dispatched by an agent · {unlinked.length}</span>
              <span className="h-px flex-1 bg-border-muted" />
            </div>
            <div className={cn("flex", narrow ? "flex-col gap-2" : "flex-wrap gap-2.5")}>
              {unlinked.map((id) => (
                <div key={id} className="relative" onPointerEnter={() => setHover(id)} onPointerLeave={() => setHover(null)}>
                  {card(id, 1, "h-16", narrow ? undefined : { width: NODE_W })}
                  {!narrow && hover === id && graph.nodes.get(id) ? (
                    <EvidenceTip graph={graph} node={graph.nodes.get(id)!} left={0} top={NODE_H + 6} />
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}

function LegendLine({ dash, children }: { dash: string | undefined; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="22" height="4" aria-hidden>
        <line x1="1" y1="2" x2="21" y2="2" strokeWidth={dash === "1.5 4" ? 2 : 1.5} strokeLinecap="round" strokeDasharray={dash} className="stroke-ink-muted/75" />
      </svg>
      {children}
    </span>
  )
}

function EvidenceTip({ graph, node, left, top }: { graph: AgentGraph; node: GraphNode; left: number; top: number }) {
  const { head, rows } = evidence(graph, node)
  return (
    <div
      role="tooltip"
      data-testid="graph-evidence"
      className="pointer-events-none absolute z-20 w-[360px] rounded-lg bg-raised px-2.5 py-2 text-xs leading-[1.1rem] text-ink-muted shadow-float"
      style={{ left, top }}
    >
      <div className="mb-1 text-sm font-medium text-ink">{head}</div>
      {rows.map(([key, value]) => (
        <div key={key} className="flex gap-2">
          <span className="w-28 shrink-0 text-ink-faint">{key}</span>
          <span className="min-w-0">{value}</span>
        </div>
      ))}
    </div>
  )
}
