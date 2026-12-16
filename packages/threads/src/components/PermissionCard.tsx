import { useEffect, useId, useRef, useState } from "react"
import { Popover } from "@base-ui/react/popover"
import { ChevronLeftIcon, ChevronRightIcon, ChevronDownIcon, EllipsisIcon, FilePenLineIcon, ListChecksIcon, LoaderCircleIcon, MessageCircleQuestionIcon, ShieldAlertIcon } from "lucide-react"

import { QuestionPreview } from "@/components/QuestionPreview"
import { displayAgentName } from "@/lib/format"
import { permissionTool } from "@/lib/permission"
import { cn } from "@/lib/utils"
import { ProviderGlyph, PROVIDER_LABEL } from "@/shell/ProviderGlyph"
import { agentInstanceKey } from "@/shared/agent-key"
import { activationBlocked, shortActivationId, type SpecialistActivation } from "@/shared/specialists"
import type { PermissionAction, PermissionOption } from "@/shared/operator-request"
import type { ViewerAgent } from "@/shared/types"

type RequestEntry = { key: string; agent: ViewerAgent; activation?: SpecialistActivation }
type Feedback = { phase: "sending" | "waiting" | "error"; message: string }

function requests(agents: ViewerAgent[]): RequestEntry[] {
  const result = new Map<string, RequestEntry>()
  for (const agent of agents) {
    const owner = agentInstanceKey(agent)
    if (agent.status === "attention") {
      const key = JSON.stringify([owner, agent.operatorRequest?.id ?? [agent.statusNote, agent.statusDetail]])
      result.set(key, { key, agent })
    }
    for (const activation of agent.specialists ?? []) {
      if (!activationBlocked(activation.phase)) continue
      const key = JSON.stringify([owner, activation.id, activation.askMessageId, activation.phase])
      result.set(key, { key, agent, activation })
    }
  }
  return [...result.values()]
}

/** Preserve the captured lines, not a reconstructed executable shell string. */
function capturedBody(body: string, tool: string): { preview: string; reason?: string } {
  const lines = body.split("\n")
  const stop = lines.findIndex((line) => /^(?:allow execution\?|do you want to .*\?)$/i.test(line.trim()))
  const content = stop < 0 ? lines : lines.slice(0, stop)
  const first = content[0]?.trim()
  if (first && (/^dangerous command detected$/i.test(first) || /^(?:bash command|edit file|create file|overwrite file|read file|fetch|web search|tool use)\b/i.test(first))) content.shift()
  const reasonIndex = content.findIndex((line) => /^\s*this command contains/i.test(line))
  const reason = reasonIndex >= 0 ? content.splice(reasonIndex, 1)[0].trim() : undefined
  return { preview: content.join("\n").trim() || body || `${tool} request details unavailable.`, reason }
}

const actionClass = "inline-flex min-h-7 min-w-0 items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-40"
const quietAction = `${actionClass} text-ink-muted hover:bg-hover hover:text-ink`

function RequestCard({ entry, canAnswer, feedback, onAnswer, onOpen }: {
  entry: RequestEntry
  canAnswer: boolean
  feedback?: Feedback
  onAnswer: (action: PermissionAction) => void
  onOpen: () => void
}) {
  const { agent, activation } = entry
  const labelId = useId()
  const request = agent.operatorRequest
  const permission = !activation && agent.statusNote?.startsWith("permission:") === true
  const native = permission && request?.kind === "permission" ? request : null
  const question = !activation && agent.statusNote === "question"
  const plan = !activation && agent.statusNote === "plan approval"
  const tool = native?.tool ?? permissionTool(agent.statusNote)
  const body = activation ? activation.askBody ?? "This activation needs a reply." : agent.statusDetail ?? ""
  const { preview, reason } = capturedBody(body, tool)
  const title = activation ? "Specialist escalation" : question ? "Agent question" : plan ? "Plan approval" :
    permission ? tool === "Bash" ? "Command approval" : ["Edit", "Write"].includes(tool) ? "File change approval" :
      tool === "Read" ? "File read approval" : "Tool approval" : "Agent needs attention"
  const Glyph = permission ? tool === "Bash" ? ShieldAlertIcon : FilePenLineIcon : plan ? ListChecksIcon : MessageCircleQuestionIcon
  const [more, setMore] = useState(false)
  const primary = native?.options.filter((o) => o.action === "allow" || o.action === "deny").sort((a,b) => Number(a.action === "allow") - Number(b.action === "allow")) ?? []
  const secondary = native?.options.filter((o) => o.action === "always" || o.action === "stop") ?? []
  const disabled = (option: PermissionOption) => !canAnswer || !!feedback || (native?.truncated === true && (option.action === "allow" || option.action === "always"))

  return (
    <section data-operator-request-card="" data-testid={permission ? "permission-card" : "operator-request-card"} data-request-kind={activation ? "specialist" : permission ? "permission" : question ? "question" : plan ? "plan" : "attention"}
      role="group" aria-labelledby={labelId} className="operator-request-surface flex min-w-0 flex-col gap-2.5 rounded-[0.625rem] border border-line p-3">
      <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Glyph className={cn("size-3.5 shrink-0", permission && tool === "Bash" ? "text-danger" : "text-icon-ink")} aria-hidden />
        <span id={labelId} className="text-sm font-medium text-ink">{title}</span>
        <span className="ml-auto flex min-w-0 items-center gap-1 text-xs text-ink-muted" title={agent.name}>
          <ProviderGlyph provider={agent.provider} />
          <span className="sr-only">{PROVIDER_LABEL[agent.provider]} · </span>
          <span className="min-w-0 truncate">{displayAgentName(agent.name, agent.repo, agent.provider)}</span>
          {activation ? <><ChevronRightIcon className="size-3 shrink-0" aria-hidden /><span className="min-w-0 truncate">{activation.specialist}</span><span className="shrink-0 font-mono text-2xs">{shortActivationId(activation.id)}</span></> : null}
        </span>
      </header>

      <div className="operator-request-body scrollbar-thin min-w-0 overflow-auto rounded-md bg-canvas px-2.5 py-2" tabIndex={0} aria-label={permission ? "Captured request" : "Request details"}>
        {question && request?.kind === "question" ? <QuestionPreview request={request} /> : permission ? (
          <>
            <div className="mb-1 text-2xs text-ink-muted">{tool} · Captured terminal view</div>
            <pre className="font-mono text-xs leading-[1.55] wrap-anywhere whitespace-pre-wrap text-ink select-text">{preview}</pre>
          </>
        ) : <p className="text-sm leading-[1.55] wrap-anywhere whitespace-pre-wrap text-ink">{body || "Request details unavailable."}</p>}
      </div>
      {reason && permission ? <p className="text-xs leading-relaxed wrap-anywhere text-ink-muted">{reason}</p> : null}
      {native?.truncated ? <p className="text-xs text-danger">The captured request is incomplete. Approve only in the terminal after reviewing the full request.</p> : null}
      {!permission || !native || !canAnswer ? (
        <p className="text-xs leading-relaxed text-ink-muted">{activation ? "Open the activation to answer using its native reply controls." : question || plan ? "Answer in the agent’s terminal. A native response adapter is not yet available." : "This request is read-only here. Review and answer in the terminal."}</p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {permission && body ? (
          <button type="button" className={quietAction} aria-expanded={more} onClick={() => setMore((value) => !value)}>
            <ChevronDownIcon className={cn("size-3", !more && "-rotate-90")} aria-hidden />{more ? "Hide prompt" : "View prompt"}
          </button>
        ) : null}
        <button type="button" className={quietAction} onClick={onOpen}>{activation ? "Open activation" : "View thread"}</button>
        <span className="flex-1" />
        {secondary.length > 0 && canAnswer ? (
          <Popover.Root>
            <Popover.Trigger type="button" aria-label="More approval options" disabled={!!feedback} className={cn(actionClass,"bg-control text-ink hover:bg-hover")}><EllipsisIcon className="size-4" aria-hidden /></Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="top" align="end" sideOffset={6} className="z-50">
                <Popover.Popup className="presence-surface flex max-w-[min(22rem,calc(100vw-2rem))] flex-col gap-1 rounded-lg border border-line p-1.5 shadow-float">
                  {secondary.map((option) => (
                    <button key={option.action} type="button" disabled={disabled(option)} onClick={() => onAnswer(option.action)}
                      className={cn(actionClass,"justify-start text-left wrap-break-word hover:bg-hover", option.action === "stop" ? "text-danger" : "text-ink")}>{option.label}</button>
                  ))}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        ) : null}
        {primary.map((option) => (
          <button key={option.action} type="button" data-permission-action={option.action} title={option.label} disabled={disabled(option)} onClick={() => onAnswer(option.action)}
            className={cn(actionClass, option.action === "allow" ? "bg-ink text-canvas hover:opacity-90" : "bg-control text-ink hover:bg-hover")}>
            {option.action === "allow" ? "Allow once" : "Deny"}
          </button>
        ))}
      </div>
      {more && body ? <pre className="operator-request-body scrollbar-thin overflow-auto rounded-md bg-canvas p-2.5 font-mono text-xs leading-[1.55] wrap-anywhere whitespace-pre-wrap text-ink-muted" tabIndex={0}>{body}</pre> : null}
      {feedback ? <p data-testid="permission-progress" role="status" className={cn("flex items-center gap-1.5 text-xs wrap-break-word", feedback.phase === "error" ? "text-danger" : "text-ink-muted")}>
        {feedback.phase === "sending" ? <LoaderCircleIcon className="size-3 shrink-0 animate-spin" aria-hidden /> : null}{feedback.message}
      </p> : null}
    </section>
  )
}

/** A single lane-aligned request at a time. Selection and in-flight feedback belong to
 * the request identity, not to the current composer target or a reused React card. */
export function OperatorRequests({ agents, canAnswer, onAnswer, onOpen }: {
  agents: ViewerAgent[]
  canAnswer: (agent: ViewerAgent) => boolean
  onAnswer: (agent: ViewerAgent, action: PermissionAction) => Promise<void>
  onOpen: (agent: ViewerAgent, activation?: SpecialistActivation) => void
}) {
  const entries = requests(agents)
  const [selected, setSelected] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({})
  const sent = useRef(new Set<string>())
  const signature = JSON.stringify(entries.map((entry) => entry.key))
  // Retire feedback once the runtime has removed the request, so a later identical
  // captured command is not permanently disabled and long-lived queues do not grow.
  useEffect(() => {
    const active = new Set<string>(JSON.parse(signature))
    for (const key of sent.current) if (!active.has(key)) sent.current.delete(key)
    setFeedback((previous) => {
      const remaining = Object.entries(previous).filter(([key]) => active.has(key))
      return remaining.length === Object.keys(previous).length ? previous : Object.fromEntries(remaining)
    })
  }, [signature])
  const index = Math.max(0, entries.findIndex((entry) => entry.key === selected))
  const entry = entries[index]
  if (!entry) return null

  async function answer(current: RequestEntry, action: PermissionAction) {
    if (current.activation || !canAnswer(current.agent) || sent.current.has(current.key)) return
    sent.current.add(current.key)
    setFeedback((previous) => ({ ...previous, [current.key]: { phase: "sending", message: "Sending answer…" } }))
    try {
      await onAnswer(current.agent, action)
      if (sent.current.has(current.key)) setFeedback((previous) => ({ ...previous, [current.key]: { phase: "waiting", message: "Answer sent. Waiting for the runtime to confirm." } }))
    } catch (reason) {
      if (sent.current.has(current.key)) setFeedback((previous) => ({ ...previous, [current.key]: { phase: "error", message: `${reason instanceof Error ? reason.message : String(reason)} Review the current request in the terminal before retrying.` } }))
    }
  }

  return (
    <div data-testid="operator-requests" className="shrink-0 px-3 sm:px-12">
      <div className="xtrm-lane mx-auto mb-2 flex w-full flex-col gap-1">
        {entries.length > 1 ? <div className="flex items-center gap-1 px-2 text-xs text-ink-muted">
          <span className="min-w-0 flex-1 truncate">{entries.length} requests need attention</span>
          <button type="button" aria-label="Previous request" className={quietAction} onClick={() => setSelected(entries[(index + entries.length - 1) % entries.length].key)}><ChevronLeftIcon className="size-3.5" aria-hidden /></button>
          <span className="tabular">{index + 1} of {entries.length}</span>
          <button type="button" aria-label="Next request" className={quietAction} onClick={() => setSelected(entries[(index + 1) % entries.length].key)}><ChevronRightIcon className="size-3.5" aria-hidden /></button>
        </div> : null}
        <RequestCard key={entry.key} entry={entry} canAnswer={canAnswer(entry.agent)} feedback={feedback[entry.key]} onAnswer={(action) => void answer(entry, action)} onOpen={() => onOpen(entry.agent, entry.activation)} />
      </div>
    </div>
  )
}
