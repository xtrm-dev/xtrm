import { ArrowRightIcon } from "lucide-react"
import { ReplyButton } from "@/components/TranscriptMessageActions"
import { PeerMessageBubble } from "@/components/PeerMessageBubble"
import { ReferenceScope } from "@/components/ReferenceScope"
import { ReferenceChip } from "@/components/ReferenceChip"
import { StatusDot } from "@/components/StatusDot"
import { SystemEventRow } from "@/components/SystemEventRow"
import { fullDate } from "@/lib/format"
import { Icon, type IconName } from "@/shell/icon"
import { specialistEventBody, specialistEventStatus, specialistEventWord, specialistIsMessage, specialistMessageFromDispatcher, specialistParties, shortActivationId, type SpecialistEventRow as Row, type SpecialistVerb } from "@/shared/specialist-events"
import { agentInstanceKey } from "@/shared/agent-key"
import type { InspectorRef } from "@/lib/inspector-overview"
import type { ViewerAgent } from "@/shared/types"

const LIFECYCLE: Record<SpecialistVerb, { label: string; icon: IconName; tone?: string }> = {
  dispatched: { label: "dispatched", icon: "network", tone: "text-accent-ink" },
  asked: { label: "asked", icon: "reply" },
  escalated: { label: "escalated", icon: "alert" },
  finished: { label: "finished", icon: "check", tone: "text-success" },
  failed: { label: "failed", icon: "circleX", tone: "text-danger" },
  stopped: { label: "stopped", icon: "stop" },
  resumed: { label: "resumed", icon: "retry", tone: "text-accent-ink" },
  retried: { label: "retried", icon: "retry", tone: "text-accent-ink" },
  replied: { label: "replied", icon: "reply" },
  steered: { label: "steered", icon: "reply" },
}

function ActivationLink({ row, onOpen, compact = false }: { row: Row; onOpen?: (row: Row) => void; compact?: boolean }) {
  const label = compact ? shortActivationId(row.activationId) : `Open ${row.specialist} activation`
  return onOpen ? <button type="button" data-specialist-meta="" onClick={() => onOpen(row)} title="Open the activation"
    className="inline-flex items-center gap-1 rounded-sm text-ink-muted hover:text-ink outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent">
    {label}<Icon name="open" size="micro" />
  </button> : <span className="font-mono text-2xs">{shortActivationId(row.activationId)}</span>
}

function SpecialistDetails({ row, onOpen, onInspectReference }: { row: Row; onOpen?: (row: Row) => void; onInspectReference?: (ref: InspectorRef) => void }) {
  return <>
    <div>{row.specialist}{row.dispatcher ? ` · ${row.dispatcher}` : ""} · {fullDate(row.at)}</div>
    {row.work ? <ReferenceChip reference={{ kind: "issue", ref: row.work }} fallback={row.work} onInspect={onInspectReference ? (ref) => { if (ref.kind === "pr" || ref.kind === "issue") onInspectReference({ kind: ref.kind, ref: ref.ref }) } : undefined} /> : null}
    <div className="flex flex-wrap items-center gap-2"><span className="font-mono">{shortActivationId(row.activationId)}</span><ActivationLink row={row} onOpen={onOpen} /></div>
    {specialistEventBody(row) ? <div className="whitespace-pre-wrap wrap-break-word text-danger">{specialistEventBody(row)}</div> : null}
  </>
}

/** Do not borrow the dispatcher's repo for prose written in a different activation worktree. */
function messageRepository(row: Row, dispatcher?: ViewerAgent): string | null {
  const activation = dispatcher?.specialists?.find(entry => entry.id === row.activationId)
  if (activation?.githubRepo) return activation.githubRepo
  if (dispatcher && activation?.worktree && activation.worktree === dispatcher.worktree) return dispatcher.githubRepo ?? null
  return null
}

export function SpecialistEventLine({ row, onOpen, dispatcher, onReply, compact = false, onInspectReference }: {
  row: Row; onOpen?: (row: Row) => void; dispatcher?: ViewerAgent; onReply?: (agent: ViewerAgent) => void; compact?: boolean; onInspectReference?: (ref: InspectorRef) => void
}) {
  const view = LIFECYCLE[row.verb]
  const body = specialistEventBody(row)
  const outbound = specialistMessageFromDispatcher(row)
  const { lead: from, to } = specialistParties(row)
  const senderKey = outbound ? (dispatcher ? `agent:${agentInstanceKey(dispatcher)}` : `name:${from.trim().toLowerCase()}`) : `specialist:${row.activationId}`
  if (specialistIsMessage(row) && body) return <div data-specialist-verb={row.verb} data-specialist-row="">
    <ReferenceScope repository={outbound ? dispatcher?.githubRepo : messageRepository(row, dispatcher)}>
      <PeerMessageBubble kind="specialist" from={from} senderRole={outbound ? dispatcher?.role : undefined} senderKey={senderKey} at={row.at} body={body} onInspectReference={onInspectReference} actions={outbound && dispatcher && onReply ? <ReplyButton agent={dispatcher} name={from} onReply={onReply} /> : null}
        header={<span data-specialist-header="" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span data-specialist-name="" data-transcript-sender="" className="font-medium text-ink" title={outbound ? "Dispatcher" : `Specialist · ${shortActivationId(row.activationId)}`}>{from}</span>
          <StatusDot status={specialistEventStatus(row.verb)} label={specialistEventWord(row)} />
          {to ? <><ArrowRightIcon className="size-3 shrink-0 text-ink-muted" aria-hidden /><span className="truncate text-ink-muted">{to}</span></> : null}
          <span className="text-2xs text-ink-muted">{view.label}</span>
          <ActivationLink row={row} onOpen={onOpen} compact />
        </span>}
      />
    </ReferenceScope>
  </div>
  const dispatch = row.verb === "dispatched" || row.verb === "resumed" || row.verb === "retried" || row.verb === "stopped"
  return <div data-specialist-verb={row.verb} data-specialist-compact={compact ? "" : undefined} data-specialist-live={row.live ? "" : undefined} data-specialist-row="">
    <SystemEventRow kind={`specialist.${row.verb}`} at={row.at} icon={view.icon} tone={view.tone}
      summary={<>{dispatch && row.dispatcher ? `${row.dispatcher} ${view.label} ` : null}<span className="font-medium text-ink">{row.specialist}</span>{!dispatch || !row.dispatcher ? ` ${view.label}` : null}{row.work ? ` · ${row.work}` : null}{row.live ? " · running" : null}{row.verb === "failed" && body ? <span className="text-danger"> · {body.split("\n")[0].slice(0, 100)}</span> : null}</>}>
      <SpecialistDetails row={row} onOpen={onOpen} onInspectReference={onInspectReference} />
    </SystemEventRow>
  </div>
}

/** Only consecutive lifecycle facts can fold; actual messages remain standalone. */
export function SpecialistEventGroup({ rows, onOpen, onInspectReference }: { rows: Row[]; onOpen?: (row: Row) => void; onInspectReference?: (ref: InspectorRef) => void }) {
  if (!rows.length) return null
  const first = rows[0]!, last = rows[rows.length - 1]!
  return <div data-specialist-group="">
    <SystemEventRow kind="specialist.group" at={last.at} icon="network" summary={<><span className="font-medium text-ink">{first.specialist}</span> · {rows.length} events{first.work ? ` · ${first.work}` : null}</>}>
      {rows.map(row => <SpecialistEventLine key={row.id} row={row} onOpen={onOpen} compact onInspectReference={onInspectReference} />)}
    </SystemEventRow>
  </div>
}
