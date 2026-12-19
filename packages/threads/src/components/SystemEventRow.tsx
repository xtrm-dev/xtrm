import type { InspectorRef } from "@/lib/inspector-overview"
import { useId, useState, type ReactNode } from "react"
import { ReferenceChip } from "@/components/ReferenceChip"
import { Icon, type IconName } from "@/shell/icon"
import { clock, fullDate } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { SystemEvent, SystemEventKind } from "@/shared/system-events"

/** A fact, not a speaker. Time is revealed without changing layout. */
export function SystemEventRow({ icon, tone, at, summary, children, kind, initiallyOpen = false, onInspect }: {
  icon: IconName; tone?: string; at: number; summary: ReactNode; children: ReactNode; kind: string; initiallyOpen?: boolean; onInspect?: () => void
}) {
  const [open, setOpen] = useState(initiallyOpen)
  const id = useId()
  return <div data-system-event={kind} className="system-event-row">
    <button type="button" className="system-event-toggle" aria-expanded={open} aria-controls={id} onClick={() => { setOpen(value => !value); if (!open) onInspect?.() }}>
      <span className="system-event-summary">
        <Icon name={icon} size="micro" className={cn("shrink-0", tone)} />
        <span className="min-w-0 wrap-break-word">{summary}</span>
        <Icon name={open ? "chevronDown" : "chevronRight"} size="micro" className="system-event-chevron shrink-0" />
      </span>
      <time className="system-event-time" title={fullDate(at)}>{clock(at)}</time>
    </button>
    <div id={id} hidden={!open} className="system-event-detail">
      {open ? children : null}
    </div>
  </div>
}

const VIEW: Record<SystemEventKind, { label: string; icon: IconName; tone?: string }> = {
  "pr.opened": { label: "opened", icon: "prOpen", tone: "text-pr-open" },
  "pr.merged": { label: "merged", icon: "prMerged", tone: "text-pr-merged" },
  "pr.closed": { label: "closed", icon: "prClosed", tone: "text-pr-closed" },
  "pr.reopened": { label: "reopened", icon: "prOpen", tone: "text-pr-open" },
  "pr.ready": { label: "ready for review", icon: "prOpen", tone: "text-pr-open" },
  "pr.draft": { label: "converted to draft", icon: "prDraft", tone: "text-pr-draft" },
  "review.approved": { label: "approved", icon: "check", tone: "text-success" },
  "review.changes_requested": { label: "changes requested", icon: "alert", tone: "text-danger" },
  "review.pass": { label: "review PASS", icon: "check", tone: "text-success" },
  "review.fail": { label: "review FAIL", icon: "circleX", tone: "text-danger" },
  "runtime.compaction": { label: "compacted context", icon: "work" },
  "journal.blocker": { label: "blocker recorded", icon: "alert", tone: "text-danger" },
  "journal.handoff": { label: "handoff recorded", icon: "reply" },
  "journal.milestone": { label: "milestone reached", icon: "check" },
  "journal.result": { label: "result recorded", icon: "check" },
  "journal.checkpoint": { label: "checkpoint", icon: "work" },
  "journal.note": { label: "note recorded", icon: "work" },
  "journal.finding": { label: "finding recorded", icon: "work" },
  "journal.decision": { label: "decision recorded", icon: "work" },
  "journal.compaction": { label: "journal compacted", icon: "work" },
  "journal.cancel": { label: "cancel recorded", icon: "stop" },
}

export function ExternalSystemEvent({ event, onInspect }: { event: SystemEvent; onInspect?: (ref: InspectorRef) => void }) {
  const view = VIEW[event.kind]
  if (!view) return null
  const pr = event.source === "github"
  const runtime = event.source === "runtime"
  const short = pr ? `#${event.ref.split("#").at(-1)}` : event.ref
  return <SystemEventRow kind={event.kind} at={event.at} icon={view.icon} tone={view.tone}
    onInspect={!runtime && onInspect ? () => onInspect({ kind: pr ? "pr" : "issue", ref: event.ref }) : undefined}
    summary={<><span className={cn("font-medium", pr ? view.tone : "text-ink")}>{pr ? `PR ${short}` : short}</span> {view.label}{event.previousHead ? " · previous revision" : ""}</>}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-ink">{event.title ?? event.ref}</span>
      {!runtime ? <ReferenceChip reference={{ kind: pr ? "pr" : "issue", ref: event.ref }} fallback={short} onInspect={onInspect ? (ref) => { if (ref.kind === "pr" || ref.kind === "issue") onInspect({ kind: ref.kind, ref: ref.ref }) } : undefined} /> : null}
    </div>
    <div>{pr ? "GitHub" : runtime ? "Runtime" : "Substrate"} · {event.actor ?? "Actor not recorded"} · {fullDate(event.at)}</div>
    {event.commit ? <div className="break-all font-mono">Reviewed {event.commit}</div> : null}
    {event.detail ? <div className="whitespace-pre-wrap wrap-break-word">{event.detail}</div> : null}
    {event.url ? <a href={event.url} target="_blank" rel="noreferrer noopener" className="self-start text-ink hover:underline">Open source <Icon name="open" size="micro" className="inline" /></a> : null}
  </SystemEventRow>
}
