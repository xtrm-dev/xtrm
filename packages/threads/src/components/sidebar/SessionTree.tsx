import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react"
import { ShieldAlertIcon } from "lucide-react"

import {
  flatten,
  navigate,
  selectedTreeRow,
  survivingFocus,
  treeScope,
  type FlatRow,
  type PaneNode,
  type SessionNode,
  type SpecialistNode,
  type WindowNode,
} from "@/lib/tree"
import {
  activationId,
  activationLabel,
  activationMetrics,
  activationRepo,
  activationStatus,
  activationVerb,
  nestedActivations,
  shortActivationId,
  type SpecialistActivation,
} from "@/shared/specialists"

/** No nest opened explicitly: every nest follows its default (§5.1). */
const NO_KEYS: ReadonlySet<string> = new Set()
import { displayAgentName } from "@/lib/format"
import { hostGlyph, hostLabel, windowHost, type HostGlyphName, type WindowHost } from "@/lib/host-glyph"
import { draftSlot, type DraftRowState } from "@/lib/draft-row"
import type { LaunchPlacement } from "@/shared/launch"
import { plusLabel, type MenuAction, type MenuTarget, type MovePlace } from "@/lib/menus"
import type { Scope } from "@/lib/scope"
import type { AgentStatus, IssueNow, ViewerAgent } from "@/shared/types"
import { SIDEBAR_DOT_SHOWN, groupRollup, sidebarDotLabel } from "@/lib/status-dot"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"
import { ProviderGlyph, PROVIDER_LABEL } from "@/shell/ProviderGlyph"

import {
  DISCLOSURE,
  INDENT_REM,
  ROW_BASE,
  ROW_ONE_LINE,
  ROW_SELECTED,
  ROW_TWO_LINE,
} from "./geometry"
import { DraftRow } from "./DraftRow"
import { openMenuFromKeyboard } from "./menu-keys"
import { MenuRow } from "./MenuRow"
import { PlusAffordance } from "./PlusAffordance"
import { RowElapsed } from "./RowElapsed"
import { SidebarDot } from "./SidebarDot"

/**
 * The host glyph (XTRM-1155): a monitor for this machine, a server for another one. Decorative — the row's
 * accessible name carries the host words — and painted in the chrome ink role, the 3:1 mark role, not a
 * text role, so a pane row and a window row read it the same way.
 */
function HostGlyph({ glyph, label, className }: { glyph: HostGlyphName; label: string; className?: string }) {
  return (
    <span
      data-testid="host-glyph"
      data-host={glyph === "monitor" ? "local" : "remote"}
      title={label}
      aria-hidden
      className={cn("flex shrink-0 items-center", className)}
    >
      <Icon name={glyph} size="xs" />
    </span>
  )
}

/**
 * The role on the metadata line, medium for every role (operator, 2026-12-15; it was semibold). Lead
 * and Manager keep their role colours (the thread view's pill colours); every other role is medium in
 * the normal line ink (operator ruling, XTRM-1028).
 */
export function RoleLabel({ role }: { role: string | null }) {
  const key = role?.trim().toLowerCase()
  if (!key) return null
  const label = key.charAt(0).toUpperCase() + key.slice(1)
  if (key === "lead") return <span data-testid="pane-role" className="shrink-0 font-medium text-role-lead-ink">{label}</span>
  if (key === "manager" || key === "coordinator") return <span data-testid="pane-role" className="shrink-0 font-medium text-role-manager-ink">{label}</span>
  return <span data-testid="pane-role" className="shrink-0 font-medium text-ink">{label}</span>
}

/**
 * A collapsed group's roll-up mark (XTRM-1307, after t3code's project-folder dot): the sidebar's own dot
 * language — the shield for an ask, the danger dot for a failure, the pulsing accent dot for work in
 * progress. Shown only while the group is collapsed; expanded rows carry each agent's own status slot.
 */
function GroupRollupDot({ status }: { status: AgentStatus }) {
  const label = sidebarDotLabel(status)
  return (
    <span
      data-testid="group-rollup-dot"
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex size-3.5 shrink-0 items-center justify-center"
    >
      {status === "attention" ? (
        <ShieldAlertIcon className="size-3 shrink-0 text-danger" aria-hidden />
      ) : (
        <span className={cn("inline-block size-1.5 shrink-0 rounded-full", status === "error" ? "bg-danger" : "bg-accent viewer-pulse")} />
      )}
    </span>
  )
}

function GroupRow({
  row,
  node,
  host,
  onToggle,
  onMenuAction,
  controlReady,
}: {
  row: FlatRow
  node: SessionNode | WindowNode
  /** The window's host, on the row that speaks for the window; null on a session row. */
  host: WindowHost | null
  onToggle: (key: string, open: boolean) => void
  onMenuAction: (action: MenuAction) => void
  controlReady: boolean
}) {
  const isSession = node.kind === "session"
  const socketLabel = isSession && !node.location.defaultSocket ? node.location.tmuxServer?.split("/").at(-1) : undefined
  const panes = isSession ? node.windows.flatMap((window) => window.panes) : node.panes
  const rollup = row.expanded
    ? null
    : groupRollup(
        panes.flatMap((pane): AgentStatus[] => [
          pane.agent.status,
          ...nestedActivations(pane.agent.specialists ?? []).map((activation) => activationStatus(activation).status),
        ]),
      )
  return (
    <>
      <span className="flex min-w-0 items-center gap-1 overflow-hidden" style={{ marginLeft: "var(--row-indent)" }}>
        {host?.glyph ? <HostGlyph glyph={host.glyph} label={host.label} className="text-icon-ink" /> : null}
        {/* Every name takes the reading role (XTRM-1155): --x-read is primary under standard text and
            #c8c8c8 under soft, so the tree follows the Colours setting the chat already follows. Level
            then reads from weight, indent and the chevron. */}
        <span
          className={cn("min-w-0 truncate text-row text-read", isSession ? "font-semibold" : "font-medium")}
          title={node.kind === "window" ? `${node.name} · window ${node.index}${host ? ` · ${host.label}` : ""}` : node.name}
        >
          {node.name}
        </span>
        {socketLabel ? (
          <span className="min-w-0 max-w-[25%] truncate text-2xs text-ink-muted" title={node.location.tmuxServer}>{socketLabel}</span>
        ) : null}
        {rollup ? <GroupRollupDot status={rollup} /> : null}
      </span>
      {/* The chevron sits right after the label, as in the Claude Code sidebar. The row selects its
          scope; the chevron alone expands and collapses (the arrow keys do too). */}
      <span
        aria-hidden
        className={cn("flex shrink-0 items-center justify-center text-ink-faint", DISCLOSURE)}
        onClick={(event) => {
          event.stopPropagation()
          onToggle(row.key, !row.expanded)
        }}
      >
        <Icon name="chevronDown" size="xs" className={cn("transition-transform", !row.expanded && "-rotate-90")} />
      </span>
      {/* The hover slot (design note §5.1): the row's "+" takes the trailing edge on hover or keyboard
          focus. It held the agent count until the operator removed it (2026-11-30): the tree is scoped
          by tmux, and the count repeated what the rows under it already show. The slot stays so the
          row never shifts when the "+" appears. */}
      <span data-count-slot="" className="relative ml-auto flex h-5 w-6 shrink-0 items-center justify-end">
        {/* A collapsed group counts what it hides, as t3code's project folder does; the hover "+" takes
            its place (the count goes invisible, not the width) while the row is hovered or focused. */}
        {!row.expanded ? (
          <span
            data-testid="group-count"
            title={isSession ? `${node.count} agent${node.count === 1 ? "" : "s"}` : `${node.panes.length} pane${node.panes.length === 1 ? "" : "s"}`}
            className={cn(
              "text-xs tabular text-ink-muted",
              controlReady && node.location.localActions && "group-hover/row:invisible group-focus-visible/row:invisible",
            )}
          >
            {(isSession ? node.count : node.panes.length) > 99 ? "99+" : isSession ? node.count : node.panes.length}
          </span>
        ) : null}
        {/* b: a session's "+" adds a window; a: a window's "+" adds a pane to it (design note §5.1). */}
        {controlReady && node.location.localActions ? <PlusAffordance
          label={plusLabel(isSession ? "session" : "window")}
          onActivate={() =>
            onMenuAction({
              kind: "create",
              placement: node.kind === "session" ? { kind: "window", session: node.name } : { kind: "pane", session: node.session, window: node.index },
            })
          }
          className="invisible absolute top-0 right-0 group-hover/row:visible group-focus-visible/row:visible"
        /> : null}
      </span>
    </>
  )
}

/**
 * The PR badge (XTRM-1307, t3code's ThreadLinkBadge): GitHub's actual state as a coloured lucide glyph
 * (`GitPullRequestArrow` open, `GitPullRequestDraft` draft, `GitPullRequestClosed` closed, `GitMerge`
 * merged) followed by the number, in the state's own ink — no pill box, as t3code draws it. `verified`
 * false means the badge still rests on Substrate's record, and the tooltip says so.
 */
const PR_STATE = {
  open: { icon: "prOpen", tone: "text-pr-open", word: "Open" },
  draft: { icon: "prDraft", tone: "text-pr-draft", word: "Draft" },
  closed: { icon: "prClosed", tone: "text-pr-closed", word: "Closed" },
  merged: { icon: "prMerged", tone: "text-pr-merged", word: "Merged" },
} as const

function PrBadge({ pr, testId }: { pr: NonNullable<IssueNow["pr"]>; testId: string }) {
  const state = PR_STATE[pr.state === "open" && pr.draft ? "draft" : pr.state]
  const title = `${pr.repository}#${pr.number} — ${state.word}${pr.verified ? "" : " (reported, not verified)"}`
  const className = "inline-flex shrink-0 items-center gap-0.5 font-normal"
  const content = (
    <>
      <Icon name={state.icon} size="micro" className={cn("shrink-0", state.tone)} />
      <span data-testid="pr-number" className={cn("truncate text-2xs leading-none tabular", state.tone)}>#{pr.number}</span>
    </>
  )
  return pr.url ? (
    <a
      data-testid={testId}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={title}
      aria-label={title}
      className={className}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {content}
    </a>
  ) : (
    <span data-testid={testId} title={title} role="img" aria-label={title} className={className}>
      {content}
    </span>
  )
}

/**
 * The activity slot carries the state as the sidebar's compact mark (dot or shield) at the row's right
 * edge. The state word lives in the mark's tooltip and the row's aria-label, not as text on the row
 * (operator, 2026-12-15: the `Failed` and `Waiting` words were redundant). Idle and waiting draw no
 * mark and no empty slot. The payload exposes no real turn start, so the row shows no elapsed duration:
 * the last-write timestamp is never turned into one.
 */
function AgentActivitySlot({ agent }: { agent: ViewerAgent }) {
  const label = sidebarDotLabel(agent.status, agent.statusNote)
  return (
    <span data-testid="pane-row-activity" title={label} className="ml-auto flex min-w-0 shrink-0 items-center justify-end gap-1 text-xs text-ink-muted">
      {SIDEBAR_DOT_SHOWN[agent.status] ? <SidebarDot status={agent.status} note={agent.statusNote} /> : null}
    </span>
  )
}

function PaneRowBody({
  pane,
  host,
  expandable,
  expanded,
  count,
  onToggle,
}: {
  pane: PaneNode
  host: { glyph: HostGlyphName; label: string } | null
  expandable: boolean
  expanded: boolean
  count: number
  onToggle: () => void
}) {
  const { agent } = pane
  // The projected claim/journal association wins over the launcher's assigned reference.
  const issueRef = agent.issueNow?.ref || agent.issue || null
  const issueTitle = agent.issueNow?.title?.trim() || null
  const issueSource = agent.issueNow?.state === "claim" ? "Live claim" : agent.issueNow?.state === "journal" ? "Last journaled issue" : "Launcher assignment"
  return (
    <span
      data-testid="pane-row-body"
      className="flex min-w-0 flex-1 flex-col"
      style={{ marginLeft: "var(--row-indent)", containerType: "inline-size", containerName: "agent-row" }}
    >
      <span data-testid="pane-row-identity" className="flex h-5 min-w-0 items-center gap-1">
        {host ? <HostGlyph glyph={host.glyph} label={host.label} className="text-icon-ink" /> : null}
        <span title={agent.name} className="min-w-0 truncate text-row font-medium text-read">
          {displayAgentName(agent.name, agent.repo, agent.provider)}
        </span>
        {expandable ? (
          <span className="flex shrink-0 items-center group-hover/row:gap-0.5 group-focus-within/row:gap-0.5">
            <span
              data-testid="specialists-count"
              aria-hidden
              title={`${count} specialist${count === 1 ? "" : "s"}`}
              className="invisible w-0 shrink-0 overflow-hidden text-right text-2xs leading-none tabular text-ink-muted group-hover/row:visible group-hover/row:w-[3.5ch] group-focus-within/row:visible group-focus-within/row:w-[3.5ch]"
            >
              {count > 99 ? "99+" : count}
            </span>
            <span
              aria-hidden
              data-testid="specialists-disclosure"
              className={cn("flex shrink-0 cursor-pointer items-center justify-center text-ink-faint", DISCLOSURE)}
              onClick={(event) => {
                event.stopPropagation()
                onToggle()
              }}
            >
              <Icon name="chevronDown" size="xs" className={cn("transition-transform", !expanded && "-rotate-90")} />
            </span>
          </span>
        ) : null}
        <AgentActivitySlot agent={agent} />
      </span>
      {issueTitle ? (
        <span data-testid="pane-row-issue-title" title={issueTitle} className="h-4 min-w-0 truncate text-xs text-ink-muted">
          {issueTitle}
        </span>
      ) : null}
      {/* Provider, role and repository lead; the issue reference and the PR sit at the trailing edge,
          the PR always last. */}
      <span data-testid="pane-row-line2" className="flex h-4 min-w-0 items-center gap-1 text-xs text-ink-muted">
        <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <ProviderGlyph provider={agent.provider} />
          <RoleLabel role={agent.role} />
          {agent.role && agent.repo ? <span data-testid="pane-row-role-dot" aria-hidden className="shrink-0 text-ink-faint">·</span> : null}
          {agent.repo ? (
            <span data-testid="pane-row-repo" className="min-w-0 truncate" title={agent.cwd}>
              {agent.repo}
            </span>
          ) : null}
        </span>
        {issueRef ? (
          <span
            data-testid="pane-row-issue-pill"
            title={`${issueRef} — ${issueSource}${issueTitle ? " · " + issueTitle : ""}`}
            className="min-w-0 max-w-[7rem] truncate font-mono text-2xs font-medium text-ink-muted"
          >
            {issueRef}
          </span>
        ) : null}
        {agent.issueNow?.pr ? <PrBadge pr={agent.issueNow.pr} testId="pane-pr-pill" /> : null}
      </span>
    </span>
  )
}

/**
 * The activation's trailing status slot, matching the pane row's: its real elapsed duration (from the
 * runtime's dispatch timestamp, never the last write) and the compact state mark at the row's right
 * edge, in the pane's dot column. The state word stays in the mark's tooltip and the row's label.
 */
function SpecialistActivitySlot({ activation }: { activation: SpecialistActivation }) {
  const state = activationStatus(activation)
  return (
    <span
      data-testid="specialist-row-activity"
      title={sidebarDotLabel(state.status, state.note)}
      className="ml-auto flex min-w-0 max-w-[40%] shrink-0 items-center justify-end gap-1 text-2xs text-ink-muted"
    >
      <RowElapsed activation={activation} className="min-w-0 max-w-full truncate" />
      {SIDEBAR_DOT_SHOWN[state.status] ? <SidebarDot status={state.status} note={state.note} /> : null}
    </span>
  )
}

/**
 * A specialist activation in the pane row's own grammar (§5.3, operator 2026-12-12 and 2026-12-15): the
 * specialist, its activation id and its status slot on the first line, the Substrate issue title when
 * present on the second, and the model · repository with the issue reference and PR on the metadata
 * line. No role word: the row is a specialist's, and saying so on every row of the nest is repetition.
 * The id is secondary metadata: compact muted mono, with the full identifier in its tooltip.
 */
function SpecialistRowBody({ node }: { node: SpecialistNode }) {
  const { activation } = node
  const repo = activationRepo(activation.worktree)
  const issueTitle = activation.issueNow?.title?.trim() || null
  return (
    <span data-testid="specialist-row-body" className="flex min-w-0 flex-1 flex-col" style={{ marginLeft: "var(--row-indent)", containerType: "inline-size", containerName: "agent-row" }}>
      <span className="flex h-5 min-w-0 items-center gap-1">
        <span data-testid="specialist-name" className="min-w-0 truncate text-row font-medium text-read">{activation.specialist}</span>
        {/* The activation id is the row's discriminator now that the work ref moved to the tooltip:
            two activations of one specialist never read alike, and the id is the runtime's own. It
            uses compact muted mono so the specialist name keeps priority. */}
        <span
          data-testid="specialist-id"
          title={activation.id}
          className="min-w-0 max-w-[40%] truncate font-mono text-2xs font-medium text-ink-muted"
        >
          {shortActivationId(activation.id)}
        </span>
        <SpecialistActivitySlot activation={activation} />
      </span>
      {issueTitle ? (
        <span data-testid="specialist-row-issue-title" title={issueTitle} className="h-4 min-w-0 truncate text-xs text-ink-muted">
          {issueTitle}
        </span>
      ) : null}
      <span data-testid="specialist-row-line2" className="flex h-4 min-w-0 items-center gap-1 text-xs text-ink-muted">
        <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {activation.model ? <span data-testid="specialist-model" title={activation.model} className="min-w-0 max-w-[58%] truncate">{activation.model}</span> : null}
          {activation.model && repo ? <span data-testid="specialist-row-role-dot" aria-hidden className="shrink-0 text-ink-faint">·</span> : null}
          {repo ? (
            <span data-testid="pane-row-repo" className="min-w-0 truncate" title={activation.worktree ?? undefined}>
              {repo}
            </span>
          ) : null}
        </span>
        {activation.issueNow ? (
          <span
            data-testid="specialist-row-issue-pill"
            title={activation.issueNow.ref}
            className="min-w-0 max-w-[7rem] truncate font-mono text-2xs font-medium text-ink-muted"
          >
            {activation.issueNow.ref}
          </span>
        ) : null}
        {activation.issueNow?.pr ? <PrBadge pr={activation.issueNow.pr} testId="specialist-pr-pill" /> : null}
      </span>
    </span>
  )
}

export function SessionTree({
  tree,
  scope,
  collapsed,
  onToggle,
  onSelect,
  onMenuAction,
  flashKey = null,
  tmuxWindows = null,
  draftRow = null,
  localHostId = null,
  controlReady = true,
  open = NO_KEYS,
  activationKey = null,
  onSelectActivation,
}: {
  tree: SessionNode[]
  scope: Scope | null
  collapsed: ReadonlySet<string>
  onToggle: (key: string, open: boolean) => void
  onSelect: (scope: Scope) => void
  onMenuAction: (action: MenuAction) => void
  /** A row that just arrived by a move: it is scrolled into view and fades in once (design note §5.5). */
  flashKey?: string | null
  /** Every window on the viewer's tmux server (/api/topology); null until read, then the tree stands in. */
  tmuxWindows?: readonly { session: string; index: number; name: string; id: string; panes: number }[] | null
  /** The open draft: its dashed row is drawn after the row its placement names (src/lib/draft-row.ts). */
  draftRow?: { placement: LaunchPlacement; state: DraftRowState } | null
  /** The viewer's own host id, once discovery reports hosts; null reads every reported host as remote. */
  localHostId?: string | null
  controlReady?: boolean
  /** The nests the operator opened explicitly; without an entry a nest is open while a child is live (§5.1). */
  open?: ReadonlySet<string>
  /** The activation the main pane shows, so its row reads as selected. */
  activationKey?: string | null
  /** Selects an activation: the main pane shows its transcript readonly (design note §5.6). */
  onSelectActivation?: (agent: ViewerAgent, activationId: string, key: string) => void
}) {
  const localHost = localHostId ?? null
  const rows = useMemo(() => flatten(tree, collapsed, open), [tree, collapsed, open])
  // The window's host, and the host a pane row carries when the pane row is the one that speaks for its
  // window: a single-pane window has no row of its own, and a mixed window defers to its panes.
  const windowHosts = useMemo(() => {
    const map = new Map<string, WindowHost>()
    for (const session of tree) for (const window of session.windows) map.set(window.key, windowHost(window.panes.map((pane) => pane.agent), localHost))
    return map
  }, [tree, localHost])
  const paneHosts = useMemo(() => {
    const map = new Map<string, { glyph: HostGlyphName; label: string }>()
    for (const session of tree) {
      for (const window of session.windows) {
        const host = windowHosts.get(window.key)
        if (!host || (window.panes.length !== 1 && !host.mixed)) continue
        for (const pane of window.panes) map.set(pane.key, { glyph: hostGlyph(pane.agent.host, localHost), label: hostLabel(pane.agent.host, localHost) })
      }
    }
    return map
  }, [tree, localHost, windowHosts])
  // The places a Move submenu lists: every session and its agent windows, as the tree knows them.
  const places = useMemo<MovePlace[]>(() => {
    const local = tree.filter((session) => session.location.localActions)
    const fromTree = local.map((session) => ({ session: session.name, windows: session.windows.map((w) => ({ id: w.windowId, index: w.index, name: w.name, agent: true })) }))
    if (!tmuxWindows?.length) return fromTree
    // tmux's own list, in the tree's session order first; a window the tree shows holds an agent.
    const agentWindows = new Set(local.flatMap((session) => session.windows.map((w) => w.windowId)))
    const order = [...local.map((session) => session.name), ...tmuxWindows.map((w) => w.session)]
    return [...new Set(order)]
      .map((session) => ({
        session,
        windows: tmuxWindows.filter((w) => w.session === session).map((w) => ({ id: w.id, index: w.index, name: w.name, agent: agentWindows.has(w.id) })),
      }))
      .filter((place) => place.windows.length > 0)
  }, [tree, tmuxWindows])
  // How many panes each window holds: tmux's count when known (non-agent panes too), else the tree's agents.
  const windowPanes = useMemo(
    () =>
      new Map<string, number>([
        ...tree.filter((session) => session.location.localActions).flatMap((session) => session.windows.map((w) => [w.windowId, w.panes.length] as [string, number])),
        ...(tmuxWindows ?? []).map((w) => [w.id, w.panes] as [string, number]),
      ]),
    [tree, tmuxWindows],
  )
  useLayoutEffect(() => {
    if (flashKey) refs.current.get(flashKey)?.scrollIntoView({ block: "nearest" })
  }, [flashKey, rows])
  const refs = useRef(new Map<string, HTMLDivElement>())
  const [focusKey, setFocusKey] = useState<string | null>(null)
  // The row that holds focus now, and the parents seen so far. When a render removes the focused
  // row (a collapsed ancestor, a pane that left tmux) focus moves to its nearest visible ancestor
  // instead of falling to the page.
  const focusedRef = useRef<string | null>(null)
  const parents = useRef(new Map<string, string | null>())
  // A window with one pane has no row of its own: its pane row stands for it.
  const selectedKey = scope ? selectedTreeRow(rows, scope) : null

  // Roving tabindex: one row is tabbable. The remembered row if it is still visible, else the
  // selected pane, else the first row.
  const tabbable =
    (focusKey && rows.some((row) => row.key === focusKey) && focusKey) ||
    (selectedKey && rows.some((row) => row.key === selectedKey) && selectedKey) ||
    rows[0]?.key ||
    null

  const focus = useCallback((key: string) => {
    setFocusKey(key)
    refs.current.get(key)?.focus()
  }, [])

  useLayoutEffect(() => {
    for (const row of rows) parents.current.set(row.key, row.parentKey)
    const held = focusedRef.current
    if (!held || rows.some((row) => row.key === held)) return
    const active = document.activeElement
    if (active && active !== document.body) return
    const target = survivingFocus(parents.current, rows, held)
    focusedRef.current = target
    if (target) focus(target)
  }, [rows, focus])

  const activate = useCallback(
    (row: FlatRow) => {
      const node = row.node
      if (node.kind === "specialist") {
        onSelectActivation?.(node.pane.agent, node.activation.id, node.key)
      } else {
        onSelect(treeScope(node))
      }
    },
    [onSelect, onSelectActivation],
  )

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>, row: FlatRow) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const action = navigate(rows, row.key, event.key)
    if (!action) return
    event.preventDefault()
    if (action.type === "focus") focus(action.key)
    else if (action.type === "toggle") onToggle(action.key, action.open)
    else activate(row)
  }

  const slot = draftRow ? draftSlot(rows, draftRow.placement) : null

  return (
    <div role="tree" aria-label="tmux sessions" className="flex flex-col">
      {rows.map((row) => {
        const node = row.node
        // A specialist activation row (design note §5.3, §5.8): the pane row's anatomy, selected as its
        // own entity, with the runtime's control channel behind its menu.
        if (node.kind === "specialist") {
          const { activation } = node
          const state = activationStatus(activation)
          const current = row.key === activationKey
          const element = (
            <div
              key={row.key}
              ref={(element) => {
                if (element) refs.current.set(row.key, element)
                else refs.current.delete(row.key)
              }}
              role="treeitem"
              aria-level={row.level}
              aria-posinset={row.index + 1}
              aria-setsize={row.siblings}
              aria-selected={current}
              aria-label={`${activationLabel(activation)}, ${sidebarDotLabel(state.status, state.note)}`}
              title={`${activation.specialist} · ${activation.work} · ${activationVerb(activation)} ${activationMetrics(activation)} · ${activationId(activation)}`}
              tabIndex={row.key === tabbable ? 0 : -1}
              data-key={row.key}
              data-activation={activation.id}
              onClick={() => {
                setFocusKey(row.key)
                onSelectActivation?.(node.pane.agent, activation.id, node.key)
              }}
              onFocus={() => {
                focusedRef.current = row.key
                setFocusKey(row.key)
              }}
              onBlur={() => {
                const key = row.key
                window.setTimeout(() => {
                  if (focusedRef.current === key && refs.current.get(key)?.isConnected) focusedRef.current = null
                }, 0)
              }}
              onKeyDown={(event) => {
                if (controlReady && node.pane.location.localActions && openMenuFromKeyboard(event)) return
                handleKeyDown(event, row)
              }}
              style={{ "--row-indent": `${(row.level - 1) * INDENT_REM}rem` } as CSSProperties}
              className={cn(
                "sp-row group/row",
                ROW_BASE,
                ROW_TWO_LINE,
                // The host may not report a model yet (a starting activation), and an empty second line
                // would collapse the row to 32 px: hold the two-line height so the list never jumps.
                "min-h-11",
                current && ROW_SELECTED,
                row.index === row.siblings - 1 && "sp-last",
                row.key === flashKey && "xtrm-row-flash",
              )}
            >
              <SpecialistRowBody node={node} />
            </div>
          )
          const target: MenuTarget = {
            kind: "specialist",
            paneId: node.pane.agent.paneId,
            rowKey: node.key,
            activationId: activation.id,
            specialist: activation.specialist,
            phase: activation.phase,
            askMessageId: activation.askMessageId ?? null,
          }
          return controlReady && node.pane.location.localActions
            ? <MenuRow key={row.key} anchor={row.key} target={target} trigger={element} onAction={onMenuAction} />
            : element
        }
        const selected = row.key === selectedKey
        // The host glyph stands beside the name it belongs to, so its words join the row's accessible name
        // rather than a separate label: the glyph itself is decorative.
        const windowRowHost = node.kind === "window" ? (windowHosts.get(row.key) ?? null) : null
        const paneRowHost = node.kind === "pane" ? (paneHosts.get(row.key) ?? null) : null
        const hostWords = node.kind === "session" ? "" : windowRowHost || paneRowHost ? `, ${(windowRowHost ?? paneRowHost)!.label}` : ""
        const label =
          node.kind === "pane"
            ? `${node.agent.name}, ${node.agent.role ? `${node.agent.role}, ` : ""}${PROVIDER_LABEL[node.agent.provider]}${node.agent.issueNow?.ref || node.agent.issue ? `, ${node.agent.issueNow?.ref || node.agent.issue}${node.agent.issueNow?.title ? ` ${node.agent.issueNow.title}` : ""}` : ""}, ${sidebarDotLabel(node.agent.status, node.agent.statusNote)}${row.expandable ? `, ${nestedActivations(node.agent.specialists ?? []).length} specialists` : ""}${hostWords}`
            : node.kind === "session"
              ? `${node.name}, ${node.count} agents${!node.location.defaultSocket && node.location.tmuxServer ? `, socket ${node.location.tmuxServer}` : ""}`
              : `${node.name}, ${node.panes.length} agents${hostWords}`
        const target: MenuTarget =
          node.kind === "pane"
            ? {
                kind: "pane",
                session: node.session,
                windowIndex: node.agent.windowIndex,
                windowName: node.agent.windowName,
                windowId: node.agent.windowId,
                alone: (windowPanes.get(node.agent.windowId) ?? 1) <= 1,
                places,
                paneId: node.agent.paneId,
                cwd: node.agent.cwd,
                worktree: node.agent.worktree ?? null,
                branch: node.agent.branch ?? null,
                status: node.agent.status,
              }
            : node.kind === "window"
              ? { kind: "window", session: node.session, windowIndex: node.index, windowName: node.name, windowId: node.windowId, places }
              : { kind: "session", session: node.name, places }
        const element = (
          <div
            ref={(element) => {
              if (element) refs.current.set(row.key, element)
              else refs.current.delete(row.key)
            }}
            role="treeitem"
            aria-level={row.level}
            aria-posinset={row.index + 1}
            aria-setsize={row.siblings}
            aria-expanded={row.expandable ? row.expanded : undefined}
            aria-selected={selected}
            aria-label={label}
            title={node.kind === "pane" ? `${node.agent.provider} · ${node.agent.windowName || `window ${node.agent.windowIndex}`} · ${node.agent.cwd}${paneRowHost ? ` · ${paneRowHost.label}` : ""} · ${sidebarDotLabel(node.agent.status, node.agent.statusNote)}` : undefined}
            tabIndex={row.key === tabbable ? 0 : -1}
            data-key={row.key}
            data-provider={node.kind === "pane" ? node.agent.provider : undefined}
            onClick={() => {
              setFocusKey(row.key)
              activate(row)
            }}
            onFocus={() => {
              focusedRef.current = row.key
              setFocusKey(row.key)
            }}
            onBlur={() => {
              // A blur that leaves the row in the document is the user moving away; a row that was
              // removed while focused stays remembered so the layout effect can recover focus.
              const key = row.key
              window.setTimeout(() => {
                if (focusedRef.current === key && refs.current.get(key)?.isConnected) focusedRef.current = null
              }, 0)
            }}
            onKeyDown={(event) => {
              if (controlReady && node.location.localActions && openMenuFromKeyboard(event)) return
              handleKeyDown(event, row)
            }}
            style={{ "--row-indent": `${(row.level - 1) * INDENT_REM}rem` } as CSSProperties}
            data-flash={row.key === flashKey ? "" : undefined}
            className={cn("group/row", ROW_BASE, node.kind === "pane" ? ROW_TWO_LINE : ROW_ONE_LINE, selected && ROW_SELECTED, row.key === flashKey && "xtrm-row-flash")}
          >
            {node.kind === "pane" ? (
              <PaneRowBody
                pane={node}
                host={paneRowHost}
                expandable={row.expandable}
                expanded={row.expanded}
                count={nestedActivations(node.agent.specialists ?? []).length}
                onToggle={() => onToggle(row.key, !row.expanded)}
              />
            ) : (
              <GroupRow row={row} node={node} host={windowRowHost} onToggle={onToggle} onMenuAction={onMenuAction} controlReady={controlReady} />
            )}
          </div>
        )
        const menuRow = controlReady && node.location.localActions
          ? <MenuRow key={row.key} anchor={row.key} target={target} trigger={element} onAction={onMenuAction} />
          : <Fragment key={row.key}>{element}</Fragment>
        if (slot?.at === "after" && slot.key === row.key) {
          return (
            <Fragment key={row.key}>
              {menuRow}
              <DraftRow level={slot.level} state={draftRow!.state} />
            </Fragment>
          )
        }
        return menuRow
      })}
    </div>
  )
}
