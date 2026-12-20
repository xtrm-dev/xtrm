import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react"
import { AgentMark } from "@/components/AgentMark"
import { RoleChip } from "@/components/RoleChip"
import { SidebarDot } from "@/components/sidebar/SidebarDot"
import { resolveReference, peekPullReference, type ResolvedReference } from "@/lib/reference-resolver"
import { displayAgentName, fullDate, relativeAge } from "@/lib/format"
import { hostGlyph, hostLabel } from "@/lib/host-glyph"
import { groupPulls, inspectorOverview, inspectorSummary, type InspectorIssue, type InspectorLinks, type InspectorPull, type InspectorRef } from "@/lib/inspector-overview"
import type { ChannelItem } from "@/lib/thread"
import { agentInstanceKey } from "@/shared/agent-key"
import { activationStatus, activationVerb, shortActivationId, type SpecialistActivation } from "@/shared/specialists"
import type { ViewerAgent } from "@/shared/types"
import type { SystemEvent } from "@/shared/system-events"
import { Icon, type IconName } from "@/shell/icon"
import { clampInspectorWidth, inspectorWidthMax, modShortcut, useNarrow } from "@/shell/layout"
import { ProviderGlyph, PROVIDER_LABEL } from "@/shell/ProviderGlyph"
import { inspectorLinks } from "./detail-api"

const EntityDetails = lazy(() => import("./EntityDetails").then(m => ({ default: m.EntityDetails })))
export type InspectorMode = "collapsed" | "floating" | "pinned"
const PR_MARK = {
  draft: { icon: "prDraft", tone: "text-pr-draft", label: "Draft" },
  open: { icon: "prOpen", tone: "text-pr-open", label: "Open" },
  closed: { icon: "prClosed", tone: "text-pr-closed", label: "Closed" },
  merged: { icon: "prMerged", tone: "text-pr-merged", label: "Merged" },
  unknown: { icon: "prOpen", tone: "text-ink-muted", label: "Unknown" },
} as const
const REVIEW_LABEL: Partial<Record<SystemEvent["kind"], string>> = {
  "review.approved": "Approved", "review.changes_requested": "Changes requested", "review.pass": "Review PASS", "review.fail": "Review FAIL",
}
const SYSTEM_LABEL: Record<SystemEvent["kind"], string> = {
  "pr.opened": "opened", "pr.merged": "merged", "pr.closed": "closed", "pr.reopened": "reopened", "pr.ready": "ready for review", "pr.draft": "draft",
  "review.approved": "Approved", "review.changes_requested": "Changes requested", "review.pass": "Review PASS", "review.fail": "Review FAIL",
  "journal.blocker": "Blocker recorded", "journal.handoff": "Handoff", "journal.milestone": "Milestone", "journal.result": "Result",
  "journal.checkpoint": "Checkpoint", "journal.note": "Note", "journal.finding": "Finding", "journal.decision": "Decision", "journal.compaction": "Journal compacted",
  "journal.cancel": "Cancelled", "runtime.compaction": "Context compacted",
}
function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return <section className="thread-inspector-section"><h3>{title}{count !== undefined ? <span> · {count}</span> : null}</h3>{children}</section>
}
function Age({ at }: { at: number }) {
  return at > 0 ? <time className="thread-inspector-age" title={fullDate(at)}>{relativeAge(at)}</time> : null
}
function AgentCard({ agent, localHost }: { agent: ViewerAgent; localHost: string | null }) {
  const name = displayAgentName(agent.name, agent.repo, agent.provider)
  return <div className="thread-inspector-agent" data-testid="inspector-agent">
    <AgentMark name={name} role={agent.role} className="size-8 self-center" />
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="min-w-0 truncate text-sm font-medium" title={agent.name}>{name}</span>
        <RoleChip role={agent.role} />
        <SidebarDot status={agent.status} note={agent.statusNote} />
        <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-ink-muted"><ProviderGlyph provider={agent.provider} /><span>{PROVIDER_LABEL[agent.provider]}</span><Icon name={hostGlyph(agent.host, localHost)} size="micro" className="ml-1" /><span className="sr-only">{hostLabel(agent.host, localHost)}</span></span>
      </div>
      {(agent.branch || agent.githubRepo || agent.repo) && <div className="mt-1 flex min-w-0 items-center gap-2 text-xs text-ink-muted">
        {agent.branch && <span className="min-w-0 truncate font-mono" title={agent.branch}>{agent.branch}</span>}
        {(agent.githubRepo || agent.repo) && <span className="ml-auto min-w-0 truncate" title={agent.githubRepo || agent.repo}>{agent.githubRepo || agent.repo}</span>}
      </div>}
    </div>
  </div>
}
function SpecialistCard({ activation, dispatcher }: { activation: SpecialistActivation; dispatcher: string }) {
  const state = activationStatus(activation)
  return <div className="thread-inspector-agent" data-testid="inspector-specialist-focus"><AgentMark name={activation.specialist} className="size-8 self-center" /><div className="min-w-0 flex-1"><div className="flex items-center gap-1.5"><span className="truncate font-medium text-sm">{activation.specialist}</span><SidebarDot status={state.status} note={state.note} /><span className="ml-auto shrink-0 text-ink-muted font-mono">{shortActivationId(activation.id)}</span></div><div className="mt-1 flex items-center gap-2 text-xs text-ink-muted"><span className="min-w-0 truncate">Dispatcher: {dispatcher}</span>{activation.model && <span className="ml-auto min-w-0 truncate">{activation.model}</span>}</div></div></div>
}
function Row({ icon, tone, primary, secondary, at = 0, onClick, id }: {
  icon: IconName; tone?: string; primary: ReactNode; secondary?: ReactNode; at?: number; onClick?: () => void; id?: string
}) {
  const content = <><Icon name={icon} size="xs" className={`shrink-0 ${tone ?? "text-ink-muted"}`} /><span className="thread-inspector-row-text"><span>{primary}</span>{secondary && <span className="thread-inspector-row-sub">{secondary}</span>}</span><Age at={at} />{onClick && <Icon name="chevronRight" size="micro" className="shrink-0 text-ink-faint" />}</>
  return onClick ? <button type="button" className="thread-inspector-row" data-inspector-ref={id} onClick={onClick}>{content}</button>
    : <div className="thread-inspector-row" data-inspector-ref={id}>{content}</div>
}
function PullRow({ pull, onInspect }: { pull: InspectorPull; onInspect: (ref: InspectorRef) => void }) {
  // A verified cache hit paints immediately, as in the transcript's rich PR chip. The
  // neutral/history fallback uses the same fixed glyph slot; metadata cannot shift the row.
  const reference = { kind: "pr" as const, ref: pull.ref }
  const [resolved, setResolved] = useState<{ ref: string; value: Extract<ResolvedReference, { kind: "pr" }> | null } | null>(null)
  useEffect(() => {
    let live = true
    const load = () => resolveReference({ kind: "pr", ref: pull.ref }, null).then(value => {
      if (live) setResolved({ ref: pull.ref, value: value?.kind === "pr" ? value : null })
    })
    void load()
    const timer = window.setInterval(() => void load(), 60_000)
    return () => { live = false; window.clearInterval(timer) }
  }, [pull.ref])
  const meta = resolved?.ref === pull.ref ? resolved.value : peekPullReference(reference, null)
  const state = meta ? meta.state === "open" && meta.draft ? "draft" : meta.state : pull.state
  const mark = PR_MARK[state ?? "unknown"]
  const review = pull.review && REVIEW_LABEL[pull.review.kind]
  const title = meta?.title ?? pull.title
  return <Row id={pull.ref} icon={mark.icon} tone={mark.tone} primary={<><span className={`font-mono ${mark.tone}`}>#{pull.ref.split("#").at(-1)}</span> {title ? ` · ${title}` : ` · ${pull.ref.split("#")[0]}`}</>}
    secondary={<>{mark.label}{state && !meta && !pull.verified ? " (reported)" : ""}{review ? ` · ${review}` : ""}</>} at={pull.at} onClick={() => onInspect({ kind: "pr", ref: pull.ref })} />
}
/** Featured PRs (latest active, latest finished) inline; earlier PRs under a collapsed chevron (XTRM-1362). */
function PullList({ pulls, onInspect, nested = false }: { pulls: InspectorPull[]; onInspect: (ref: InspectorRef) => void; nested?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const groups = useMemo(() => groupPulls(pulls), [pulls])
  const featured = [groups.active, groups.finished].filter((pull): pull is InspectorPull => pull !== undefined)
  // The child wrapper draws tree elbows anchored to .thread-inspector-tree; standalone rows stay bare.
  const pullRow = (pull: InspectorPull) => nested
    ? <div key={pull.ref} className="thread-inspector-child"><PullRow pull={pull} onInspect={onInspect} /></div>
    : <PullRow key={pull.ref} pull={pull} onInspect={onInspect} />
  return <>
    {featured.map(pullRow)}
    {groups.earlier.length > 0 && <>
      <button type="button" className="thread-inspector-plain inline-flex items-center gap-1" data-testid="inspector-earlier-pulls" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
        <Icon name={expanded ? "chevronDown" : "chevronRight"} size="micro" />{expanded ? "Hide earlier PRs" : `Show ${groups.earlier.length} earlier PRs`}
      </button>
      {expanded && groups.earlier.map(pullRow)}
    </>}
  </>
}
function IssueRow({ issue, onInspect }: { issue: InspectorIssue; onInspect: (ref: InspectorRef) => void }) {
  const state = issue.association === "claim" ? "Live claim" : issue.association === "journal" ? "Last journaled" : "Assigned"
  return <div data-testid="inspector-issue-group">
    <Row id={issue.ref} icon="work" primary={<><span className="font-mono">{issue.ref}</span>{issue.title ? ` · ${issue.title}` : ""}</>}
      secondary={`${state} · ${issue.owners.join(", ")}`} at={issue.at} onClick={() => onInspect({ kind: "issue", ref: issue.ref })} />
    {issue.pulls.length > 0 && <div className="thread-inspector-tree"><PullList pulls={issue.pulls} onInspect={onInspect} nested /></div>}
  </div>
}
function eventTarget(event: SystemEvent): InspectorRef | null {
  return event.source === "github" ? { kind: "pr", ref: event.ref } : event.source === "substrate" ? { kind: "issue", ref: event.ref } : null
}
function EventRow({ event, onInspect }: { event: SystemEvent; onInspect: (ref: InspectorRef) => void }) {
  const target = eventTarget(event)
  const ref = event.source === "github" ? `PR #${event.ref.split("#").at(-1)}` : event.ref
  return <Row icon={event.source === "github" ? event.kind.startsWith("review.") ? "check" : event.kind === "pr.merged" ? "prMerged" : event.kind === "pr.closed" ? "prClosed" : event.kind === "pr.draft" ? "prDraft" : "prOpen" : "work"}
    primary={`${ref} · ${SYSTEM_LABEL[event.kind]}${event.previousHead ? " · previous revision" : ""}`} secondary={event.actor ?? undefined} at={event.at}
    onClick={target ? () => onInspect(target) : undefined} />
}
export function InspectorDock({ mode, onMode, onOpen, locked, onLock, agents, timeline, scopeLabel, scopeKey, localHost, target, onInspect, onBack, onOpenActivation, detached, specialistFocus, width, onWidthChange }: {
  mode: InspectorMode; onMode: (mode: InspectorMode) => void; onOpen: () => void; locked: boolean; onLock: () => void;
  agents: readonly ViewerAgent[]; timeline: readonly ChannelItem[]; scopeLabel: string; scopeKey: string; localHost: string | null;
  target: InspectorRef | null; onInspect: (ref: InspectorRef) => void; onBack: () => void;
  onOpenActivation: (agent: ViewerAgent, activationId: string) => void; detached: boolean; specialistFocus?: { activation: SpecialistActivation; dispatcher: string } | null;
  width: number; onWidthChange: (width: number) => void
}) {
  const baseline = useMemo(() => inspectorOverview(agents, timeline), [agents, timeline])
  const wanted = baseline.issues.slice(0, 8).map(i => i.ref).sort().join(",")
  const [results, setResults] = useState<{ key: string; links: InspectorLinks[] } | null>(null)
  const [expandedActivity, setExpandedActivity] = useState(false)
  // Pinned detail expansion (XTRM-1348): a detail opens wide over the chat; the toggle
  // returns it to column width. detailWidth is the dragged wide width (null = CSS default).
  const [detailWide, setDetailWide] = useState(true)
  const [detailWidth, setDetailWidth] = useState<number | null>(null)
  const [resizing, setResizing] = useState(false)
  const asideRef = useRef<HTMLElement>(null)
  const dragRef = useRef<{ x: number; width: number } | null>(null)
  const narrow = useNarrow()
  const bodyRef = useRef<HTMLDivElement>(null)
  const overviewScroll = useRef(0)
  useEffect(() => {
    if (!wanted) return
    let live = true
    const load = () => Promise.allSettled(wanted.split(",").map(inspectorLinks)).then(items => {
      if (live) setResults({ key: wanted, links: items.flatMap(i => i.status === "fulfilled" ? [i.value] : []) })
    })
    void load()
    const timer = window.setInterval(() => void load(), 60_000)
    return () => { live = false; window.clearInterval(timer) }
  }, [wanted])
  const overview = useMemo(() => results?.key === wanted && results.links.length > 0 ? inspectorOverview(agents, timeline, results.links) : baseline, [baseline, agents, timeline, results, wanted])
  const summary = useMemo(() => inspectorSummary(overview), [overview])
  useEffect(() => { setExpandedActivity(false); overviewScroll.current = 0; if (bodyRef.current) bodyRef.current.scrollTop = 0 }, [scopeKey])
  const targetKey = target ? `${target.kind}:${target.ref}` : ""
  useEffect(() => { setDetailWide(true); setDetailWidth(null) }, [targetKey])
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = targetKey ? 0 : overviewScroll.current }, [targetKey])
  useEffect(() => {
    if (mode === "collapsed") return
    const key = (event: KeyboardEvent) => {
      // Do not steal Escape from the composer, a dialog or a menu.
      if (event.key === "Escape" && event.target instanceof Node && bodyRef.current?.parentElement?.contains(event.target)) {
        event.preventDefault(); onMode("collapsed")
      }
    }
    document.addEventListener("keydown", key)
    return () => document.removeEventListener("keydown", key)
  }, [mode, onMode])
  if (mode === "collapsed") {
    const pull = summary.pulls
    const people = specialistFocus ? 1 : agents.length
    const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
    const metrics: { key: string; icon: IconName; tone?: string; count: number; label: string }[] = [
      { key: "agents", icon: "agents", count: people, label: plural(people, "agent") },
      { key: "issues", icon: "work", count: summary.issues, label: plural(summary.issues, "issue") },
      { key: "open", icon: "prOpen", tone: "text-pr-open", count: pull.open, label: plural(pull.open, "open PR", "open PRs") },
      { key: "merged", icon: "prMerged", tone: "text-pr-merged", count: pull.merged, label: plural(pull.merged, "merged PR", "merged PRs") },
    ]
    if (pull.draft) metrics.push({ key: "draft", icon: "prDraft", tone: "text-pr-draft", count: pull.draft, label: plural(pull.draft, "draft PR", "draft PRs") })
    if (pull.closed) metrics.push({ key: "closed", icon: "prClosed", tone: "text-pr-closed", count: pull.closed, label: plural(pull.closed, "closed PR", "closed PRs") })
    if (pull.unknown) metrics.push({ key: "unknown", icon: "prOpen", count: pull.unknown, label: plural(pull.unknown, "unknown PR", "unknown PRs") })
    if (summary.specialists) metrics.push({ key: "specialists", icon: "network", count: summary.specialists, label: plural(summary.specialists, "specialist") })
    if (summary.events) metrics.push({ key: "events", icon: "activity", count: summary.events, label: plural(summary.events, "event") })
    const description = metrics.map(metric => metric.label).join(" · ")
    return (
      <button
        type="button"
        className="thread-inspector-summary"
        data-testid="inspector-summary"
        aria-label={`Open inspector — ${description}`}
        aria-expanded={false}
        title={`${description} · ${modShortcut("I")} to open inspector`}
        onClick={onOpen}
      >
        <span className="thread-inspector-summary-mark" aria-hidden><Icon name="panelRight" size="sm" /></span>
        <span className="thread-inspector-summary-metrics">
          {metrics.map(metric => (
            <span key={metric.key} className="thread-inspector-summary-metric" data-summary-metric={metric.key} title={metric.label}>
              <Icon name={metric.icon} size="micro" className={metric.tone ?? "text-ink-muted"} />
              <span>{metric.count}</span>
            </span>
          ))}
        </span>
      </button>
    )
  }
  const inspect = (ref: InspectorRef) => { if (!target && bodyRef.current) overviewScroll.current = bodyRef.current.scrollTop; onInspect(ref) }
  // Pinned resize (XTRM-1348): the card is right-anchored, so dragging its left edge left widens.
  // Overview/narrow detail resizes the reserved column; a wide detail resizes only itself.
  const pinned = mode === "pinned"
  const wide = pinned && !!target && detailWide && !narrow
  const frameWidth = () => asideRef.current?.closest<HTMLElement>("[data-thread-inspector-frame]")?.clientWidth ?? window.innerWidth
  const applyWidth = (desired: number) => {
    const fw = frameWidth()
    if (wide) setDetailWidth(clampInspectorWidth(desired, fw, width))
    else onWidthChange(clampInspectorWidth(desired, fw))
  }
  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { x: event.clientX, width: asideRef.current?.getBoundingClientRect().width ?? width }
    setResizing(true)
  }
  const onResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragRef.current
    if (!start) return
    applyWidth(start.width + (start.x - event.clientX))
  }
  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    setResizing(false)
  }
  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const current = asideRef.current?.getBoundingClientRect().width ?? width
    const next = event.key === "ArrowLeft" ? current + 16 : event.key === "ArrowRight" ? current - 16 : event.key === "Home" ? (wide ? width : 0) : event.key === "End" ? Number.MAX_SAFE_INTEGER : null
    if (next === null) return
    event.preventDefault()
    applyWidth(next)
  }
  const linkedIssues = target?.kind === "pr" ? [...new Set(overview.issues.flatMap(i => i.pulls.filter(p => p.ref.toLowerCase() === target.ref.toLowerCase()).flatMap(p => p.issueRefs)))] : []
  const card = <aside ref={asideRef} id="thread-inspector" data-testid="thread-inspector" data-mode={mode} data-detail={target ? "true" : "false"} data-expanded={pinned && target ? String(detailWide) : undefined} className="thread-inspector" aria-label="Inspector" style={pinned && !narrow ? { width: wide ? (detailWidth ?? undefined) : width } : undefined}>
    {pinned && !narrow && <div className="thread-inspector-resize" data-testid="inspector-resize-handle" data-dragging={resizing || undefined} role="separator" aria-label="Resize inspector" aria-orientation="vertical" aria-valuemin={wide ? width : 272} aria-valuemax={inspectorWidthMax(frameWidth())} aria-valuenow={wide ? (detailWidth ?? width) : width} tabIndex={0} onPointerDown={onResizePointerDown} onPointerMove={onResizePointerMove} onPointerUp={endResize} onPointerCancel={endResize} onKeyDown={onResizeKeyDown} />}
    <header className="thread-inspector-header">
      {target && <button className="thread-inspector-icon" type="button" title="Back to overview" aria-label="Back to overview" onClick={onBack}><span aria-hidden>‹</span></button>}
      <span className="min-w-0 flex-1 truncate font-medium">{target ? target.kind === "pr" ? "Pull request" : "Substrate issue" : "Inspector"}</span>
      {target && pinned && !narrow && <button className="thread-inspector-icon" type="button" data-testid="inspector-expand" aria-pressed={detailWide} aria-label={detailWide ? "Show detail at column width" : "Expand detail"} title={detailWide ? "Show detail at column width" : "Expand detail"} onClick={() => setDetailWide(v => !v)}><Icon name={detailWide ? "shrink" : "expand"} size="xs" /></button>}
      <button className="thread-inspector-icon" type="button" disabled={!!specialistFocus} data-testid="inspector-lock" aria-label={locked ? "Follow focused thread" : "Lock current focus"} title={locked ? "Follow focused thread" : "Lock current focus"} aria-pressed={locked} onClick={onLock}><Icon name={locked ? "lock" : "lockOpen"} size="xs" /></button>
      <button className="thread-inspector-icon" type="button" data-testid="inspector-pin" aria-label={mode === "pinned" ? "Float inspector" : "Pin inspector as column"} title={mode === "pinned" ? "Float inspector" : "Pin inspector as column"} aria-pressed={mode === "pinned"} onClick={() => onMode(mode === "pinned" ? "floating" : "pinned")}><Icon name="panelRight" size="sm" /></button>
      <button className="thread-inspector-icon" type="button" aria-label="Collapse inspector" title="Collapse inspector" onClick={() => onMode("collapsed")}><Icon name="close" size="sm" /></button>
    </header>
    <div className="thread-inspector-body" ref={bodyRef}>
      {target ? <Suspense fallback={<p className="thread-inspector-loading">Loading detail…</p>}><EntityDetails key={targetKey} target={target} onInspect={inspect} linkedIssues={linkedIssues} repository={agents.find(a => a.githubRepo)?.githubRepo ?? null} /></Suspense> : <>
        <div className="thread-inspector-scope"><span className="truncate" title={scopeLabel}>{scopeLabel}</span>{locked && <span>Locked</span>}</div>
        <div className="flex flex-col gap-1.5">{specialistFocus ? <SpecialistCard {...specialistFocus} /> : agents.map(a => <AgentCard key={agentInstanceKey(a)} agent={a} localHost={localHost} />)}</div>
        {overview.issues.length > 0 && <Section title="Current work" count={overview.issues.length}>{overview.issues.map(i => <IssueRow key={i.ref} issue={i} onInspect={inspect} />)}</Section>}
        {overview.pulls.length > 0 && <Section title="Pull requests" count={overview.pulls.length}><PullList pulls={overview.pulls} onInspect={inspect} /></Section>}
        {!specialistFocus && overview.specialists.length > 0 && <Section title="Specialists" count={overview.specialists.length}>{overview.specialists.map(({agent,activation}) => {
          const state = activationStatus(activation)
          return <Row key={`${agentInstanceKey(agent)}:${activation.id}`} icon="network" tone={state.status === "error" ? "text-danger" : state.status === "working" ? "text-success" : "text-ink-muted"}
            primary={activation.specialist} secondary={`${activationVerb(activation)}${activation.work ? ` · ${activation.work}` : ""} · ${shortActivationId(activation.id)}`}
            at={activation.lastActivityAt} onClick={() => onOpenActivation(agent, activation.id)} />
        })}</Section>}
        <Section title="Background tasks"><p className="thread-inspector-empty">Runtime task inventory unavailable.</p></Section>
        {overview.events.length > 0 && <Section title="Recent activity">{detached && <p className="thread-inspector-empty">From last viewed transcript</p>}{overview.events.slice(0, expandedActivity ? 40 : 3).map(e => <EventRow key={e.id} event={e} onInspect={inspect} />)}
          {overview.events.length > 3 && <button className="thread-inspector-plain" type="button" onClick={() => setExpandedActivity(v => !v)}>{expandedActivity ? "Show less" : "Show earlier activity"}</button>}</Section>}
        {!agents.length && <p className="thread-inspector-empty">No agents in this scope.</p>}
      </>}
    </div>
  </aside>
  // Pinned reserves the column layout space in a static wrapper; the card itself is
  // absolutely positioned against the frame, so a wide detail can grow left over the
  // chat without reflowing the lane (XTRM-1348).
  return pinned && !narrow ? <div className="thread-inspector-reserved" style={{ width: width + 12 }}>{card}</div> : card
}
